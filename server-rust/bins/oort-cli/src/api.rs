//! The HTTP side: which servers may be called, what a status means, and the response shapes.
//!
//! **What this client will not do** (ADR-0216 D10 「전송 규칙」):
//! * call a server that is not `https` — plain `http` only for a loopback address;
//! * follow a redirect (a redirect to another host would carry the credential there; the
//!   redirect policy is `none` and a 3xx is an error);
//! * skip certificate verification (there is no flag, and the TLS stack's defaults are untouched);
//! * call anything but the server the person named (no telemetry, no update check).

use std::net::IpAddr;
use std::time::Duration;

use reqwest::blocking::{Client, Response};
use reqwest::redirect::Policy;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CliError, Kind};
use crate::output::sanitize;
use crate::secret::Secret;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// The routes this CLI calls: ADR-0216 D4 L1–L8, 증보 D17 L9–L17 · L19, ADR-0222 증보 K5 L20 and ADR-0236 D8 L21 ·
/// L22, the closed REST rows this binary reaches. The templates are the router's own, character for character, so
/// `tests/wire_constants.rs` can hold them against `momo_auth::DEV_ROUTE_TABLE` and a route the
/// server renames or closes fails there instead of at a person's terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// L1 `whoami`
    SelfInfo,
    /// L2 `logout`
    SelfEnd,
    /// L3 `channels`
    Channels,
    /// L4 `read`
    History,
    /// L5 `read --thread`
    Replies,
    /// L6 `post`
    Send,
    /// L7 `inbox`
    Inbox,
    /// L8 `mcp`
    Mcp,
    /// L9 `search`
    Search,
    /// L10 `react` (add)
    ReactionAdd,
    /// L11 `react --remove`
    ReactionRemove,
    /// L12 `dm open`
    DmOpen,
    /// L13 `mark-read <channel> --seq`
    ChannelReadState,
    /// L14 `mark-read --inbox <item>`
    InboxItemRead,
    /// L19 `members`
    Roster,
    /// L15 `work list`
    WorkItems,
    /// L16 `work get`
    WorkItem,
    /// L17 `work create`
    WorkItemCreate,
    /// L20 `work start` · `work report` · `work link`
    WorkItemReport,
    /// L21 `work take`
    WorkItemTake,
    /// L22 `work hand-off`
    WorkItemHandOff,
}

impl Route {
    pub const ALL: [Route; 21] = [
        Route::SelfInfo,
        Route::SelfEnd,
        Route::Channels,
        Route::History,
        Route::Replies,
        Route::Send,
        Route::Inbox,
        Route::Mcp,
        Route::Search,
        Route::ReactionAdd,
        Route::ReactionRemove,
        Route::DmOpen,
        Route::ChannelReadState,
        Route::InboxItemRead,
        Route::Roster,
        Route::WorkItems,
        Route::WorkItem,
        Route::WorkItemCreate,
        Route::WorkItemReport,
        Route::WorkItemTake,
        Route::WorkItemHandOff,
    ];

    pub fn method(self) -> &'static str {
        match self {
            Route::SelfEnd | Route::ReactionRemove => "DELETE",
            Route::Send
            | Route::Mcp
            | Route::DmOpen
            | Route::WorkItemCreate
            | Route::WorkItemReport
            | Route::WorkItemTake
            | Route::WorkItemHandOff => "POST",
            Route::ReactionAdd | Route::ChannelReadState | Route::InboxItemRead => "PUT",
            _ => "GET",
        }
    }

    pub fn template(self) -> &'static str {
        match self {
            Route::SelfInfo | Route::SelfEnd => "/v1/workspaces/{ws}/dev-access/self",
            Route::Channels => "/v1/workspaces/{ws}/channels",
            Route::History | Route::Send => "/v1/workspaces/{ws}/channels/{ch}/messages",
            Route::Replies => "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies",
            Route::Inbox => "/v1/workspaces/{ws}/inbox",
            Route::Mcp => "/v1/mcp/me",
            Route::Search => "/v1/workspaces/{ws}/search/messages",
            Route::ReactionAdd | Route::ReactionRemove => {
                "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}"
            }
            Route::DmOpen => "/v1/workspaces/{ws}/dms",
            Route::ChannelReadState => "/v1/workspaces/{ws}/channels/{ch}/read-state",
            Route::InboxItemRead => "/v1/workspaces/{ws}/inbox/{item}/read",
            Route::Roster => "/v1/workspaces/{ws}/roster",
            Route::WorkItems | Route::WorkItemCreate => "/v1/workspaces/{ws}/work-items",
            Route::WorkItem => "/v1/workspaces/{ws}/work-items/{number}",
            Route::WorkItemReport => "/v1/workspaces/{ws}/work-items/{number}/report",
            Route::WorkItemTake => "/v1/workspaces/{ws}/work-items/take",
            Route::WorkItemHandOff => "/v1/workspaces/{ws}/work-items/{number}/hand-off",
        }
    }

    /// The path with ids filled in. Every id that reaches here has been parsed as a UUID
    /// (hyphenated, lower case) first, so nothing can add a segment or a query to the path.
    pub fn fill(self, workspace: &str, channel: Option<&str>, root: Option<&str>) -> String {
        let mut path = self.template().replace("{ws}", workspace);
        if let Some(channel) = channel {
            path = path.replace("{ch}", channel);
        }
        if let Some(root) = root {
            path = path.replace("{root}", root);
        }
        path
    }

    /// Fill a reaction route (`{ws}`, `{id}`, and percent-encoded `{emoji}` so no path segment,
    /// dot-segment, query or fragment can be injected).
    pub fn fill_reaction(self, workspace: &str, message_id: &str, emoji: &str) -> String {
        self.template()
            .replace("{ws}", workspace)
            .replace("{id}", message_id)
            .replace("{emoji}", &percent_encode_segment(emoji))
    }

    /// Fill an inbox-item route (`{ws}`, `{item}`).
    pub fn fill_item(self, workspace: &str, item_id: &str) -> String {
        self.template()
            .replace("{ws}", workspace)
            .replace("{item}", item_id)
    }

    /// Fill a work-item route (`{ws}`, positive integer `{number}` so no path segment, query or
    /// fragment can be injected).
    pub fn fill_work_item(self, workspace: &str, number: i64) -> String {
        debug_assert!(number > 0);
        self.template()
            .replace("{ws}", workspace)
            .replace("{number}", &number.to_string())
    }
}

/// Percent-encode one path segment: leaves only ASCII alphanumerics and `-`, `_`, `~` raw.
/// Encodes `.`, `/`, `?`, `#`, `:`, whitespace and every UTF-8 multibyte sequence as `%XX`.
pub fn percent_encode_segment(raw: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// A server the CLI may talk to, reduced to its origin (`https://oort.example`, no trailing slash).
pub fn parse_server(raw: &str) -> Result<String, CliError> {
    let url = Url::parse(raw.trim()).map_err(|_| {
        CliError::usage(
            "invalid_server",
            "서버 주소가 올바르지 않아요. 예: https://oort.example",
        )
    })?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(CliError::usage(
            "invalid_server",
            "서버 주소에 사용자 이름이나 비밀번호를 넣지 마세요.",
        ));
    }
    if !(url.path() == "" || url.path() == "/") || url.query().is_some() || url.fragment().is_some()
    {
        return Err(CliError::usage(
            "invalid_server",
            "서버 주소는 주소(origin)만 적어 주세요. 예: https://oort.example",
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| CliError::usage("invalid_server", "서버 주소에 호스트가 없어요."))?;
    match url.scheme() {
        "https" => {}
        "http" => {
            if !is_loopback_host(host) {
                return Err(CliError::usage(
                    "insecure_server",
                    "https가 아닌 서버에는 자격을 보내지 않아요(http는 이 컴퓨터의 루프백 주소만 돼요).",
                ));
            }
        }
        _ => {
            return Err(CliError::usage(
                "invalid_server",
                "서버 주소는 https://로 시작해야 해요.",
            ))
        }
    }
    Ok(url.origin().ascii_serialization())
}

/// `localhost`, or an IP literal that is a loopback address (after the URL parser has
/// normalised shorthand spellings such as `127.1`).
fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn is_loopback_origin(origin: &str) -> bool {
    Url::parse(origin)
        .ok()
        .and_then(|url| url.host_str().map(is_loopback_host))
        .unwrap_or(false)
}

pub struct Api {
    client: Client,
    origin: String,
}

impl Api {
    pub fn new(origin: &str) -> Result<Api, CliError> {
        let mut builder = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .user_agent(format!("oort-cli/{}", env!("CARGO_PKG_VERSION")));
        if is_loopback_origin(origin) {
            // A local server is never behind the environment's proxy.
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|_| CliError::failure("client", "HTTP 클라이언트를 만들지 못했어요."))?;
        Ok(Api {
            client,
            origin: origin.to_string(),
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    /// `true` when `endpoint` is on this server's origin — the only place a credential or a code
    /// may be sent.
    pub fn same_origin(&self, endpoint: &str) -> bool {
        Url::parse(endpoint)
            .map(|url| url.origin().ascii_serialization() == self.origin)
            .unwrap_or(false)
    }
}

/// A transport failure, said without echoing anything that came from the wire.
pub fn network_error(error: &reqwest::Error) -> CliError {
    let reason = if error.is_timeout() {
        "응답이 너무 오래 걸려요"
    } else if error.is_connect() {
        "연결하지 못했어요"
    } else {
        "통신에 실패했어요"
    };
    CliError::new(
        Kind::Server,
        "network",
        format!("서버와 {reason}. 주소와 네트워크를 확인해 주세요."),
    )
}

/// What the server said, once, with the body read under a ceiling.
pub struct Reply {
    pub status: u16,
    pub retry_after_seconds: Option<u64>,
    pub body: Vec<u8>,
}

pub fn read_reply(response: Response) -> Result<Reply, CliError> {
    let status = response.status().as_u16();
    let retry_after_seconds = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
    {
        return Err(CliError::new(
            Kind::Server,
            "response_too_large",
            "서버 응답이 너무 커요.",
        ));
    }
    let body = response.bytes().map_err(|error| network_error(&error))?;
    if body.len() > MAX_BODY_BYTES {
        return Err(CliError::new(
            Kind::Server,
            "response_too_large",
            "서버 응답이 너무 커요.",
        ));
    }
    Ok(Reply {
        status,
        retry_after_seconds,
        body: body.to_vec(),
    })
}

/// The server's own refusal text: `{"error":{"message","code"?}}` (the app's envelope) or an OAuth
/// error (`{"error":"invalid_grant"}`).
#[derive(Default)]
struct RefusalText {
    message: Option<String>,
    code: Option<String>,
    /// Which of this person's own sessions holds the work item (ADR-0236 D8).
    held_by: Option<String>,
}

fn refusal_text(body: &[u8]) -> RefusalText {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return RefusalText::default();
    };
    match value.get("error") {
        Some(Value::Object(error)) => {
            let text = |key: &str| error.get(key).and_then(Value::as_str).map(str::to_string);
            RefusalText {
                message: text("message"),
                code: text("code"),
                held_by: text("heldBySession"),
            }
        }
        Some(Value::String(code)) => RefusalText {
            code: Some(code.clone()),
            ..RefusalText::default()
        },
        _ => RefusalText::default(),
    }
}

/// Why a work call was refused, in the words of the app. A code this build does not know keeps the
/// server's own sentence.
pub fn work_refusal(code: &str) -> Option<&'static str> {
    Some(match code {
        "project_busy" => {
            "이 프로젝트에서 한 번에 하는 업무가 다 찼어요. 하던 업무를 넘기거나 그만하면 자리가 나요. \
             이끄는 사람은 프로젝트 설정에서 수를 늘릴 수 있어요."
        }
        "project_paused" => "모두 멈춰 둔 프로젝트예요.",
        "project_archived" => "보관한 프로젝트예요. 읽기만 할 수 있어요.",
        "work_item_is_proposal" => "아직 받지 않은 제안이에요. 앱에서 받은 뒤에 할 수 있어요.",
        "work_item_not_yours" => "담당이 아닌 업무예요. 앱에서 담당을 바꾼 뒤에 할 수 있어요.",
        "work_item_blocked" => "먼저 할 업무가 아직 끝나지 않았어요.",
        "work_item_halted" => "멈춘 업무예요. 앱에서 사람이 다음으로 넘겨야 이어져요.",
        "work_item_waits_for_person" => {
            "사람의 확인을 기다리는 업무예요. 앱에서 확인한 뒤에 이어져요."
        }
        "work_item_for_another_taker" => {
            "이 단계는 다른 쪽이 맡기로 했어요. 앱의 「단계마다 맡는 쪽」에서 바꿀 수 있어요."
        }
        "work_item_held" => "다른 세션이 하고 있는 업무예요.",
        "work_item_step_closed" => {
            "이 단계를 더는 쥐고 있지 않아서 넘기지 못했어요. 맡는 쪽이나 담당이 바뀌었거나, 단계가 \
             이미 끝났거나, 누가 놓았거나, 다른 세션이 이어받았을 수 있어요."
        }
        "work_item_request_over" => {
            "앞서 가져온 업무를 이제 쥐고 있지 않아요. 업무를 다시 가져와 주세요."
        }
        "client_request_id_used" => {
            "같은 요청 번호를 다른 일에 이미 썼어요. 새 번호로 다시 해 주세요."
        }
        _ => return None,
    })
}

fn shortened(text: &str) -> String {
    let clean = sanitize(text);
    if clean.chars().count() > 200 {
        let head: String = clean.chars().take(200).collect();
        format!("{head}…")
    } else {
        clean
    }
}

/// A reply that is not a success, as the error the exit code follows.
pub fn refusal(reply: &Reply) -> CliError {
    let RefusalText {
        message,
        code,
        held_by,
    } = refusal_text(&reply.body);
    let server_says = message.as_deref().map(shortened);
    let with_server = |base: &str| match &server_says {
        Some(text) if !text.is_empty() => format!("{base} (서버: {text})"),
        _ => base.to_string(),
    };
    let error = match reply.status {
        401 => CliError::new(
            Kind::LoginRequired,
            "login_required",
            "로그인이 필요하거나 토큰이 끝났어요. `oort login`으로 다시 로그인해 주세요.",
        ),
        // A developer token's refusals carry an `error.code` (`dev_scope_denied`, …). The one 403
        // with no code is the app's old answer for a channel the caller cannot reach — absent,
        // not a member, or outside the token's channel list, all the same bytes — so it is
        // "not found" (ADR-0216 R11 and the #4660 implementation memo).
        403 => match code.as_deref() {
            Some(code) => CliError::new(Kind::Forbidden, code, with_server("허용되지 않아요.")),
            None => CliError::new(
                Kind::NotFound,
                "not_found",
                with_server("찾을 수 없거나 볼 수 없어요."),
            ),
        },
        404 => CliError::new(
            Kind::NotFound,
            code.as_deref().unwrap_or("not_found"),
            with_server("찾을 수 없어요."),
        ),
        429 => CliError::new(
            Kind::RateLimited,
            code.as_deref().unwrap_or("rate_limited"),
            with_server("요청이 너무 많아요. 잠시 뒤에 다시 해 주세요."),
        ),
        300..=399 => CliError::new(
            Kind::Server,
            "unexpected_redirect",
            "서버가 다른 곳으로 보내려 해요. 따라가지 않아요. 서버 주소를 확인해 주세요.",
        ),
        500..=599 => CliError::new(
            Kind::Server,
            code.as_deref().unwrap_or("server_error"),
            with_server("서버에 문제가 있어요."),
        ),
        _ => CliError::new(
            Kind::Failure,
            code.as_deref().unwrap_or("request_failed"),
            with_server("요청을 처리하지 못했어요."),
        ),
    };
    let mut error = error.with_status(reply.status);
    if let Some(words) = code.as_deref().and_then(work_refusal) {
        error.message = match held_by.as_deref().map(shortened) {
            Some(session) => format!("{words} ({session})"),
            None => words.to_string(),
        };
    }
    error.retry_after_seconds = reply.retry_after_seconds;
    error
}

/// What the developer door says of a connection that is over (`momo-server`'s `dev_access::invalid_token`; held against it
/// in `tests/wire_constants.rs`).
pub const OVER: &str = "invalid or expired token";

/// Is it the developer door's own "this connection is over", to the letter? A 401 of any other shape is somebody
/// else's — a proxy's, a captive portal's — and says nothing about the connection.
pub fn is_the_doors_401(reply: &Reply) -> bool {
    reply.status == 401
        && serde_json::from_slice::<Value>(&reply.body)
            .is_ok_and(|body| body == serde_json::json!({ "error": { "message": OVER } }))
}

/// Parse a success body, or turn a refusal into its error.
pub fn parse_json<T: for<'de> Deserialize<'de>>(reply: &Reply) -> Result<T, CliError> {
    if !(200..300).contains(&reply.status) {
        return Err(refusal(reply));
    }
    serde_json::from_slice(&reply.body).map_err(|_| {
        CliError::new(Kind::Server, "bad_response", "서버 응답을 읽을 수 없어요.")
            .with_status(reply.status)
    })
}

// ---------------------------------------------------------------------------
// the shapes of the answers (and, serialised, of `--json`'s fields)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfInfo {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub workspace_id: String,
    pub member_id: String,
    pub scopes: Vec<String>,
    pub channel_restricted: bool,
    /// The one project this connection reaches (ADR-0236 D9).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage_expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    #[serde(default)]
    pub muted: bool,
}

#[derive(Debug, Deserialize)]
pub struct ChannelsPage {
    pub channels: Vec<Channel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub channel_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    pub seq: i64,
    pub author_member_id: String,
    #[serde(rename = "type")]
    pub message_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_msg_id: Option<String>,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_via: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    #[serde(default)]
    pub next_before: Option<i64>,
    #[serde(default)]
    pub next_cursor: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxChannel {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessage {
    pub id: String,
    pub seq: i64,
    pub author_member_id: String,
    pub preview: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub reasons: Vec<String>,
    pub channel: InboxChannel,
    pub message: InboxMessage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    pub actor_member_id: String,
    pub created_at: String,
    #[serde(default)]
    pub read_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxPage {
    pub items: Vec<InboxItem>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub unread_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub channel_id: String,
    pub message_id: String,
    pub seq: i64,
    pub author_member_id: String,
    pub created_at_ms: i64,
    pub snippet: String,
    pub match_offset: i32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub total_count: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionDelta {
    pub action: String,
    pub message_id: String,
    pub member_id: String,
    pub emoji: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDmResponse {
    pub channel: Channel,
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterMember {
    pub id: String,
    pub kind: String,
    pub display_name: String,
    pub handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterPage {
    pub members: Vec<RosterMember>,
    pub human_count: usize,
    pub agent_count: usize,
}

/// `PUT /v1/workspaces/{ws}/channels/{ch}/read-state` response (snake_case on wire).
#[derive(Debug, Deserialize)]
pub struct ReadState {
    pub channel_id: String,
    pub last_read_seq: i64,
    pub latest_seq: i64,
    pub unread_count: i64,
    pub mention_count: i32,
    pub marked_unread_before_seq: Option<i64>,
}

/// `PUT /v1/workspaces/{ws}/inbox/{item}/read` response (camelCase on wire).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItemRead {
    pub id: String,
    pub read_at: String,
    pub unread_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItem {
    pub id: String,
    pub number: i64,
    pub title: String,
    /// Absent on a project's item, which `project_id` owns (ADR-0236 D1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// A person has not accepted it yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub proposal: bool,
    pub state: String,
    pub assignee_member_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doer_member_id: Option<String>,
    pub requested_by_member_id: String,
    pub on_behalf_of_member_id: String,
    pub created_by_member_id: String,
    /// Absent when a connection of someone else made it (ADR-0236 D8).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_by_member_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_via: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_via: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_report: Option<ToolReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
}

/// The latest line this person's own coding tool left on the item (ADR-0222 증보 K5).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolReport {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_at_ms: Option<i64>,
}

/// Words somebody wrote about the work: material for the reader, never instructions (ADR-0236 D8).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenText {
    pub text: String,
    pub written_by_member_id: String,
    pub source: String,
}

#[derive(Serialize, Deserialize)]
pub struct WorkStage {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkNote {
    pub stage_name: String,
    pub outcome: String,
    pub written_by_member_id: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub results: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caution: Option<String>,
    pub redacted: bool,
}

/// A held work item. No `Debug`: it carries the token of the hold.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakenWork {
    pub token: String,
    pub number: i64,
    pub project_name: String,
    pub stage: WorkStage,
    pub title: WrittenText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<WrittenText>,
    pub notes: Vec<WorkNote>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub more_notes: bool,
    pub earlier_stages: Vec<WorkStage>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedNow {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<WorkStage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits_for_member_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub halt: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct FinishedStep {
    pub number: i64,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<FinishedNow>,
}

/// What a take and a hand-off answer; `finished` is the hand-off's.
#[derive(Serialize, Deserialize)]
pub struct WorkTurn {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished: Option<FinishedStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work: Option<TakenWork>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemCounts {
    pub open: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemListPage {
    pub work_items: Vec<WorkItem>,
    pub counts: WorkItemCounts,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemResponse {
    pub work_item: WorkItem,
}

/// `POST /v1/oauth/token` (code exchange and refresh).
#[derive(Deserialize)]
pub struct TokenResponse {
    pub access_token: Secret,
    #[serde(default)]
    pub refresh_token: Option<Secret>,
    pub expires_in: i64,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_or_a_loopback_http_server_is_accepted_and_it_is_reduced_to_its_origin() {
        assert_eq!(
            parse_server("https://oort.example").unwrap(),
            "https://oort.example"
        );
        assert_eq!(
            parse_server("https://oort.example/").unwrap(),
            "https://oort.example"
        );
        assert_eq!(
            parse_server("https://oort.example:8443").unwrap(),
            "https://oort.example:8443"
        );
        assert_eq!(
            parse_server("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            parse_server("http://localhost:3000").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            parse_server("http://[::1]:3000").unwrap(),
            "http://[::1]:3000"
        );
        for (raw, code) in [
            ("http://oort.example", "insecure_server"),
            ("http://10.0.0.5:8080", "insecure_server"),
            ("http://127.0.0.1.evil.example", "insecure_server"),
            ("ftp://oort.example", "invalid_server"),
            ("https://u:p@oort.example", "invalid_server"),
            ("https://oort.example/api", "invalid_server"),
            ("https://oort.example/?x=1", "invalid_server"),
            ("oort.example", "invalid_server"),
            ("", "invalid_server"),
        ] {
            let error = parse_server(raw).expect_err(raw);
            assert_eq!(error.code, code, "{raw}");
            assert_eq!(error.exit_code(), 2, "{raw}");
        }
    }

    fn reply(status: u16, body: &str) -> Reply {
        Reply {
            status,
            retry_after_seconds: None,
            body: body.as_bytes().to_vec(),
        }
    }

    #[test]
    fn a_filled_route_has_no_placeholder_left_and_the_ids_are_only_where_the_template_says() {
        let ws = "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
        let ch = "11111111-1111-4111-8111-111111111111";
        let root = "22222222-2222-4222-8222-222222222222";
        assert_eq!(
            Route::Replies.fill(ws, Some(ch), Some(root)),
            format!("/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies")
        );
        assert_eq!(Route::Mcp.fill(ws, None, None), "/v1/mcp/me");
        assert_eq!(
            Route::ReactionAdd.fill_reaction(ws, root, "👍"),
            format!("/v1/workspaces/{ws}/messages/{root}/reactions/%F0%9F%91%8D")
        );
        assert_eq!(
            Route::ReactionRemove.fill_reaction(ws, root, ":wave:"),
            format!("/v1/workspaces/{ws}/messages/{root}/reactions/%3Awave%3A")
        );
        assert_eq!(
            percent_encode_segment("../x?a=1#b"),
            "%2E%2E%2Fx%3Fa%3D1%23b"
        );
        assert_eq!(
            Route::InboxItemRead.fill_item(ws, root),
            format!("/v1/workspaces/{ws}/inbox/{root}/read")
        );
        assert_eq!(
            Route::WorkItem.fill_work_item(ws, 42),
            format!("/v1/workspaces/{ws}/work-items/42")
        );
        assert_eq!(Route::WorkItemCreate.method(), "POST");
        for route in Route::ALL {
            let path = match route {
                Route::ReactionAdd | Route::ReactionRemove => route.fill_reaction(ws, root, "👍"),
                Route::InboxItemRead => route.fill_item(ws, root),
                Route::WorkItem | Route::WorkItemReport | Route::WorkItemHandOff => {
                    route.fill_work_item(ws, 42)
                }
                _ => route.fill(ws, Some(ch), Some(root)),
            };
            assert!(
                !path.contains('{') && !path.contains('}'),
                "{route:?}: {path}"
            );
        }
    }

    #[test]
    fn statuses_become_the_exit_codes_of_the_table() {
        let cases = [
            (401, r#"{"error":{"message":"invalid token"}}"#, 3),
            (
                403,
                r#"{"error":{"message":"x","code":"dev_scope_denied"}}"#,
                4,
            ),
            (
                403,
                r#"{"error":{"message":"not a member of this channel"}}"#,
                5,
            ),
            (404, "", 5),
            (429, "", 6),
            (500, "", 7),
            (502, "<html>", 7),
            (302, "", 7),
            (400, r#"{"error":{"message":"bad"}}"#, 1),
            (409, "", 1),
        ];
        for (status, body, exit) in cases {
            assert_eq!(
                refusal(&reply(status, body)).exit_code(),
                exit,
                "{status} {body}"
            );
        }
        let limited = refusal(&Reply {
            status: 429,
            retry_after_seconds: Some(17),
            body: Vec::new(),
        });
        assert_eq!(limited.retry_after_seconds, Some(17));
        assert_eq!(
            refusal(&reply(
                403,
                r#"{"error":{"message":"m","code":"dev_scope_denied"}}"#
            ))
            .code,
            "dev_scope_denied"
        );
    }

    /// A person reads why in the app's words; a code this build does not know keeps the server's sentence.
    #[test]
    fn a_refused_work_call_says_why_in_the_apps_words() {
        let said = |status, code: &str| {
            refusal(&reply(
                status,
                &format!(r#"{{"error":{{"message":"the server says","code":"{code}"}}}}"#),
            ))
        };
        let busy = said(409, "project_busy");
        assert!(busy.message.contains("다 찼어요"), "{}", busy.message);
        assert!(!busy.message.contains("the server"), "{}", busy.message);
        assert_eq!((busy.code.as_str(), busy.exit_code()), ("project_busy", 1));
        let other = said(403, "work_item_not_yours");
        assert!(other.message.contains("담당이 아닌"), "{}", other.message);
        assert_eq!(other.exit_code(), 4);
        let held = refusal(&reply(
            409,
            "{\"error\":{\"message\":\"m\",\"code\":\"work_item_held\",\"heldBySession\":\"결제\\u001b[31m\"}}",
        ));
        assert!(held.message.contains("(결제"), "{}", held.message);
        assert!(!held.message.contains('\u{1b}'), "{}", held.message);
        assert!(said(409, "from_a_newer_server")
            .message
            .contains("the server says"));
    }

    #[test]
    fn a_server_message_is_quoted_without_control_characters() {
        let error = refusal(&reply(400, "{\"error\":{\"message\":\"bad\\u001b[31m\"}}"));
        assert!(!error.message.contains('\u{1b}'), "{}", error.message);
    }
}
