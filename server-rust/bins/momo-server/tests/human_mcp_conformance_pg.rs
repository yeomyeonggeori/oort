//! ADR-0216 D5 (#4661) — the **human MCP**, `POST /v1/mcp/me`, proved over the real router on a
//! real PostgreSQL (`momo_app`, NOBYPASSRLS). Rows of the red-proof table covered here: R13 (the
//! two send budgets a developer-token send spends beside the door's), R14 (a)–(e) and R15 for
//! this route; R1(b) lives beside R1(a) in `dev_token_door_conformance_pg`. `#[ignore]`: it needs
//! a pgvector/pg18 superuser URL, so run it on an isolated database and one test thread:
//!
//! ```text
//! DATABASE_URL=postgres://momo:<pw>@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test human_mcp_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! Every test builds its own workspace (달무리 스튜디오), its own people (이도현 holds the tokens;
//! 박서연 and 최민수 write what the tools read) and its own server. Every "refused / empty /
//! nothing stored" assertion sits beside the same request that must have worked, and every claim
//! that a tool answers "as the REST row" is made by calling **the REST row** with the same token
//! and comparing the two bodies — the oracle is the route the tool wraps, not a copy of its
//! output.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `tools_list_shows_exactly_the_tools_of_the_tokens_scopes_in_both_eras_and_annotates_them` | R14 (a)(b): the 「읽기만」 token lists four tools and `oort_me_post` answers like an unknown name; every entry carries the four hints and only the send is not read-only; both eras; `serverInfo` is `oort-me`; no structure/decide/propose tool exists; the first answers announce tools alone and the three event methods answer like an unknown method (ADR-0162 증보 12 EV2 ①) | the view stops filtering by scope, an annotation flips, a structure tool appears, the event door opens here |
//! | `each_tool_answers_with_the_body_of_the_rest_row_it_wraps` | R14 (d): whoami, channels, read (history + thread, with paging arguments), inbox (with filter and cursor) and post equal the REST row's body for the same token; the inbox carries no approval card though one is pending | a tool computes its own answer, drops the marker (the card appears), or maps an argument differently |
//! | `a_restricted_token_reaches_the_same_channels_through_every_tool_as_through_the_rest_rows` | R14 (d) · R11: outside the token's list (unlisted, not a member, no such channel) read, thread and post are the REST row's one refusal and a send stores nothing; the list and the inbox count only the listed channel; a channel the person left is refused | a tool skips the channel restriction or the membership check |
//! | `a_post_is_sent_as_the_person_marked_dev_stored_once_and_carries_nothing_else` | R12 via MCP: `sent_via = 'dev'`, `sentVia` in the echo, a retry lands once, a thread reply works, the session's copy is unmarked, and every key outside the five (`props`, `runId`, … `sentVia`) is refused with nothing stored | the mark is read from the call, a field leaks into the send, a retry doubles |
//! | `the_send_budgets_are_the_rest_rows_budgets_not_a_second_set` | R13 via MCP: the token's send budget and the member's send budget are the counters REST spends — a send over either is a 429 with `Retry-After` on both doors, a read is still served, the door's per-token budget counts MCP POSTs and a 429 writes nothing | the post tool stops spending a budget, or spends one of its own |
//! | `only_a_post_is_answered_and_a_foreign_origin_is_refused_before_anything_is_spent` | R14 (e): every other method is the door's 403 (a session's is 401), never 200; an `Origin` the operator did not name is a 403 with no body, no `used` row and no spent budget | another method answers, the Origin check moves behind the door |
//! | `the_transport_is_bounded_stateless_and_private` | the wire discipline: no query, one `Content-Type`, 64 KiB, an object (no batch), JSON `Accept`; `Cache-Control: private, no-store`; no `Mcp-Session-Id` echoed; a token outside `Authorization` is no credential | the route drifts from the Agent Port's transport rules |
//! | `an_admitted_call_leaves_one_used_row_for_the_template_and_no_tool_content` | R15 via MCP: one `auth.dev_token.used` row per admitted POST, `detail` the closed vocabulary with the template `/v1/mcp/me`; no row of the workspace's audit holds the message text, a channel id or the token | a tool writes its arguments or results into an audit row |
//! | `the_door_judges_revocation_and_the_role_policy_on_every_mcp_call` | D3 · D7 through the MCP route: a revoked card is the unknown-token 401, a demoted holder gets 403 `dev_access_denied` on the next call | the route caches an admission |
//! | `every_closed_table_row_is_paired_with_a_restriction_test` | ADR-0216 증보 R24 (d): every closed-table row names its restriction test (or addresses no channel), and the named test exists | a row is added without a restriction test |
//! | `a_search_is_the_rest_rows_answer_and_a_restriction_narrows_the_range_itself` | 증보 L9 · D20 · R24 (b) · R30: tool body = REST body; a restricted page is full inside its channels and pages on there; unlisted, non-member and missing channels are one 404; a cursor from another range is 400 both ways; an extra query key is 400 for a token only; a read floor holds through the tool | the restriction becomes a filter or is dropped, the 404 differs, the cursor seal is skipped, the query gate is dropped |
//! | `the_search_budget_is_one_counter_for_both_doors_and_a_guest_connection_cannot_search` | 증보 D25 · R27 · D29: 20 searches over REST and MCP together, the 21st is 429 + `Retry-After` on both; a guest cannot be issued search, does not list it, and REST answers 403 `dev_scope_denied` | either door stops spending the shared counter, or a guest connection reaches search |
//! | `a_reaction_is_the_rest_rows_answer_and_outside_the_restriction_is_a_missing_message` | 증보 L10 · L11 · D21 · R24 (b) · R30: tool = REST body; one row for a repeated reaction; a deleted message is 400; for a restricted token B, C, a message below the read floor and a missing one are one 404 on both doors and both verbs; the unrestricted token keeps the app's 403 | the restriction check moves behind the membership check or is dropped |
//! | `a_read_mark_moves_forward_keeps_a_mark_unread_and_outside_the_restriction_is_a_non_member` | 증보 L13 · D23: tool = REST body; never backwards; a mark-unread survives the token's read; `read_intent` · `mark_unread_before_seq` are 400 for a token; outside the restriction = the non-member 403 | the body gate or the restriction check is dropped |
//! | `an_inbox_mark_is_my_item_inside_the_restriction_counts_inside_it_and_read_all_stays_closed` | 증보 L14 · D18 3 · D23: B, someone else's item, an admin notice and a missing id are one 404; the count is the restriction's and excludes admin notices; a left channel's item is 404 for a token only; the read-alls stay off the table | the reach check, admin-notice exclusion, or the narrowed count is dropped |
//! | `the_write_budget_is_one_counter_for_send_reaction_and_marks_and_a_guest_cannot_write` | 증보 D25 · R27 · D29: send, reaction and marks share the token's write budget on both doors; a guest is never issued the scopes and a member turned guest loses them | a write row stops spending the shared counter, a guest reaches a write |
//! | `a_connections_read_is_pinned_to_background_by_the_handler_itself` | 증보 D23 · review r1 H1: past the body gate, the handler still pins a connection's read to background and leaves the mark; the session's same bodies set and clear it | the handler stops pinning the intent or the mark for a connection |
//! | `a_login_connection_keeps_its_write_budget_across_a_refresh` | 증보 D25 · review r1: a login lineage that spent its write budget is still 429 after a refresh (new access row, same connection) on REST and the tool; another lineage writes | the write key goes back to the access row |
//! | `a_login_connections_dm_open_and_rest_send_share_one_write_budget_across_a_refresh` | 증보 D22 · D25: a login connection's MCP DM open and REST sends share one write budget across a refresh (429 on both doors); another lineage is served | the DM tool's budget goes back to the access row, or the tool stops spending the write budget |
//! | `claude_codes_own_handshake_is_admitted_directly_and_its_extra_client_info_is_kept_nowhere` | #5787 · ADR-0216 증보 2026-11-14: Claude Code's direct handshake (modern `server/discover`, legacy `initialize` with no version header, `notifications/initialized`, `tools/list`, `tools/call` in both eras) with `description`·`websiteUrl`·`icons`·a vendor key in `clientInfo` is admitted with the bytes the three-key `clientInfo` gets; a bad known key beside them is still -32602; no answer and no audit row of the workspace holds an unknown key's value | the door refuses an unknown `clientInfo` key again, or an unknown key's value reaches an answer or an audit row |

#[path = "common/apps_pg.rs"]
mod apps_pg;

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::OnceLock;

use apps_pg::{
    ensure_schema_and_roles, momo_app_pool, seed_human, seed_managed_agent, seed_workspace,
    superuser_pool, TEST_JWT_SECRET,
};
use momo_auth::{
    issue_dev_card_in_tx, DevIssueError, DevTool, NewDevCard, DEV_FIXED_POLICY,
    DEV_READ_ONLY_SCOPES, DEV_ROUTE_TABLE, DEV_SCOPES,
};

/// Every scope a channel-restricted connection may carry: `DEV_SCOPES` but the two a channel
/// restriction cannot narrow (「새 DM 열기」 · 「멤버 보기」, ADR-0216 증보 D22 · D28).
const RESTRICTABLE_SCOPES: [&str; 11] = [
    "dev:identity",
    "dev:channels:read",
    "dev:messages:read",
    "dev:messages:write",
    "dev:inbox:read",
    "dev:search",
    "dev:reactions:write",
    "dev:read-state:write",
    "dev:work:read",
    "dev:work:write",
    "dev:work:report",
];

use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::{DevAccessConfig, RateLimitConfig};
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// What the app has always answered for a channel the caller cannot reach (403, not 404).
const NOT_A_MEMBER: &str = "not a member of this channel";
const MODERN: &str = "2026-07-28";
const LEGACY: &str = "2025-11-25";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

// ---------------------------------------------------------------------------
// what a request answered
// ---------------------------------------------------------------------------

/// Status, headers (but the clock) and the body bytes of one answer — everything a client could
/// tell two answers apart by.
#[derive(Clone, PartialEq, Eq)]
struct Reply {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

impl std::fmt::Debug for Reply {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "{} {:?} {}",
            self.status,
            self.headers,
            self.text()
        )
    }
}

impl Reply {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|error| panic!("the body is not JSON ({error}): {self:?}"))
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }

    /// The status, with the whole answer in the failure message.
    fn expect(&self, status: u16) -> &Reply {
        assert_eq!(self.status, status, "{self:?}");
        self
    }

    /// `Retry-After` as whole seconds.
    fn retry_after(&self) -> u64 {
        self.header("retry-after")
            .unwrap_or_else(|| panic!("no Retry-After: {self:?}"))
            .parse()
            .unwrap_or_else(|_| panic!("Retry-After is not whole seconds: {self:?}"))
    }
}

/// What a `tools/call` answered once the JSON-RPC envelope is peeled: whether the tool refused,
/// and the `structuredContent`. The two halves of the result are held to be one object.
#[derive(Debug)]
struct ToolOutcome {
    is_error: bool,
    structured: Value,
}

fn outcome(reply: &Reply) -> ToolOutcome {
    reply.expect(200);
    let body = reply.json();
    let result = &body["result"];
    assert!(result.is_object(), "no result: {reply:?}");
    let structured = result["structuredContent"].clone();
    let text = result["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("no text content: {reply:?}"));
    assert_eq!(
        serde_json::from_str::<Value>(text).expect("the text half is JSON"),
        structured,
        "the text half and the structured half describe one object"
    );
    ToolOutcome {
        is_error: result["isError"]
            .as_bool()
            .unwrap_or_else(|| panic!("isError is not a boolean: {reply:?}")),
        structured,
    }
}

/// The REST row's own refusal, in the shape a tool carries it: its status beside its error body.
fn refusal_of(rest: &Reply) -> Value {
    assert!(
        rest.status >= 400 && rest.status < 500,
        "not a refusal: {rest:?}"
    );
    json!({"status": rest.status, "error": rest.json()["error"].clone()})
}

fn tool_names(listing: &Value) -> BTreeSet<String> {
    listing["result"]["tools"]
        .as_array()
        .unwrap_or_else(|| panic!("no tool array: {listing}"))
        .iter()
        .map(|tool| tool["name"].as_str().expect("a tool name").to_string())
        .collect()
}

fn names(list: &[&str]) -> BTreeSet<String> {
    list.iter().map(|name| (*name).to_string()).collect()
}

// ---------------------------------------------------------------------------
// the world
// ---------------------------------------------------------------------------

struct World {
    http: reqwest::Client,
    base: String,
    su: PgPool,
    app: PgPool,
    ws: Uuid,
}

struct Person {
    id: Uuid,
    /// A real session access token (the `token` row exists), for the REST rows a person calls.
    jwt: String,
}

#[derive(Debug, Clone, Copy)]
enum Era {
    Legacy,
    Modern,
}

/// How a seeded message relates to the others. All off = a plain message, now.
#[derive(Default, Clone, Copy)]
struct Say {
    reply_to: Option<Uuid>,
    root: Option<Uuid>,
    mention: Option<Uuid>,
    minutes_ago: i64,
}

/// What the tables hold for one channel (and the outbox for its workspace) — what a refused send
/// must leave exactly as it was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Ledger {
    messages: i64,
    last_seq: i64,
    outbox: i64,
}

impl World {
    /// A fresh workspace behind a server whose state `shape` builds from the plain one.
    async fn with_state(shape: impl FnOnce(AppState) -> AppState) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let ws = seed_workspace(&su).await;
        let state = shape(AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind the server under test");
        let address: SocketAddr = listener.local_addr().expect("the server's address");
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                build_app(state).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        World {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("an HTTP client"),
            base: format!("http://{address}"),
            su,
            app,
            ws,
        }
    }

    async fn person(&self, role: &str, name: &str) -> Person {
        let (id, jwt) = seed_human(&self.su, self.ws, role, name).await;
        Person { id, jwt }
    }

    /// A public channel with `members` in it, named so that a list sorts predictably.
    async fn room(&self, name: &str, members: &[Uuid]) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
             VALUES ($1, $2, 'public'::channel_kind, $3, $4)",
        )
        .bind(id)
        .bind(self.ws)
        .bind(name)
        .bind(members[0])
        .execute(&self.su)
        .await
        .expect("seed channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(id)
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("seed channel_seq");
        for member in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(self.ws)
            .bind(id)
            .bind(member)
            .execute(&self.su)
            .await
            .expect("seed membership");
        }
        id
    }

    /// One text message, inserted with plain SQL so the projection triggers fire exactly as they
    /// do for the real writers (an inbox item per quote, mention and thread reply).
    async fn say(&self, channel: Uuid, author: Uuid, body: &str, how: Say) -> Uuid {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 \
             RETURNING last_seq",
        )
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("bump channel_seq");
        let id = Uuid::new_v4();
        let props = match how.mention {
            Some(member) => json!({"mention_member_ids": [member.to_string()]}),
            None => json!({}),
        };
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
                                  author_member_id, type, body, props, reply_to_id, root_id, \
                                  created_at) \
             VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6, $7, $8, $9, \
                     now() - ($10::bigint * interval '1 minute'))",
        )
        .bind(id)
        .bind(self.ws)
        .bind(channel)
        .bind(seq)
        .bind(author)
        .bind(body)
        .bind(props)
        .bind(how.reply_to)
        .bind(how.root)
        .bind(how.minutes_ago)
        .execute(&self.su)
        .await
        .expect("seed message");
        id
    }

    /// A pending approval card in `channel`, requested by `agent`.
    async fn pending_approval(&self, channel: Uuid, agent: Uuid, note: &str) {
        let run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(run)
        .bind(self.ws)
        .bind(agent)
        .bind(channel)
        .execute(&self.su)
        .await
        .expect("seed agent_run");
        sqlx::query(
            "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, \
                                   payload) \
             VALUES ($1, $2, $3, $4, 'tool_call', $5)",
        )
        .bind(self.ws)
        .bind(run)
        .bind(channel)
        .bind(agent)
        .bind(json!({"note": note}))
        .execute(&self.su)
        .await
        .expect("seed approval");
    }

    /// A developer card, issued through the domain function exactly as the route does.
    async fn card(&self, member: Uuid, scopes: &[&str], channels: Option<&[Uuid]>) -> String {
        self.card_row(member, scopes, channels).await.1
    }

    /// The same, with the `token` row's id (for the rows a test reads back).
    async fn card_row(
        &self,
        member: Uuid,
        scopes: &[&str],
        channels: Option<&[Uuid]>,
    ) -> (Uuid, String) {
        let ws = self.ws;
        let card = NewDevCard {
            label: "달무리 시험 도구".to_string(),
            tool: DevTool::Cli,
            scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            channel_ids: channels.map(<[Uuid]>::to_vec),
            expires_in_days: 30,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("the card transaction")
        .expect("an admin may hold a card");
        (issued.id, issued.secret)
    }

    // ---- requests -------------------------------------------------------

    fn ws_url(&self, tail: &str) -> String {
        format!("{}/v1/workspaces/{}/{tail}", self.base, self.ws)
    }

    async fn send_request(&self, request: reqwest::RequestBuilder) -> Reply {
        let response = request.send().await.expect("send the request");
        let status = response.status().as_u16();
        let mut headers: BTreeMap<String, String> = BTreeMap::new();
        for (name, value) in response.headers() {
            // The clock differs between any two answers and says nothing.
            if name.as_str() == "date" {
                continue;
            }
            let value = value.to_str().unwrap_or("<binary>").to_string();
            headers
                .entry(name.as_str().to_string())
                .and_modify(|joined| {
                    joined.push_str(", ");
                    joined.push_str(&value);
                })
                .or_insert(value);
        }
        let body = response.bytes().await.expect("read the body").to_vec();
        Reply {
            status,
            headers,
            body,
        }
    }

    /// A REST row with a bearer.
    async fn rest(&self, method: Method, tail: &str, bearer: &str, body: Option<&Value>) -> Reply {
        let mut request = self
            .http
            .request(method, self.ws_url(tail))
            .bearer_auth(bearer);
        if let Some(body) = body {
            request = request.json(body);
        }
        self.send_request(request).await
    }

    async fn get(&self, bearer: &str, tail: &str) -> Reply {
        self.rest(Method::GET, tail, bearer, None).await
    }

    async fn rest_send(&self, bearer: &str, channel: Uuid, body: &Value) -> Reply {
        self.rest(
            Method::POST,
            &format!("channels/{channel}/messages"),
            bearer,
            Some(body),
        )
        .await
    }

    /// One JSON-RPC POST to the human MCP.
    async fn rpc(&self, bearer: Option<&str>, era: Era, method: &str, params: Value) -> Reply {
        let (version, params) = match era {
            Era::Legacy => (LEGACY, params),
            Era::Modern => {
                let mut params = params;
                params["_meta"] = json!({
                    "io.modelcontextprotocol/protocolVersion": MODERN,
                    "io.modelcontextprotocol/clientCapabilities": {},
                });
                (MODERN, params)
            }
        };
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let mut request = self
            .http
            .post(format!("{}/v1/mcp/me", self.base))
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", version)
            .header("mcp-method", method)
            .json(&body);
        if method == "tools/call" {
            request = request.header("mcp-name", params["name"].as_str().expect("a tool name"));
        }
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        self.send_request(request).await
    }

    async fn list(&self, bearer: &str, era: Era) -> Reply {
        self.rpc(Some(bearer), era, "tools/list", json!({})).await
    }

    /// `tools/call` in the legacy era (stateless, so no `initialize` first).
    async fn call(&self, bearer: &str, tool: &str, arguments: Value) -> Reply {
        self.call_in(bearer, Era::Legacy, tool, arguments).await
    }

    async fn call_in(&self, bearer: &str, era: Era, tool: &str, arguments: Value) -> Reply {
        self.rpc(
            Some(bearer),
            era,
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        )
        .await
    }

    /// A tool call that must have run, whatever it answered.
    async fn tool(&self, bearer: &str, tool: &str, arguments: Value) -> ToolOutcome {
        outcome(&self.call(bearer, tool, arguments).await)
    }

    // ---- what the database holds ------------------------------------------

    async fn ledger(&self, channel: Uuid) -> Ledger {
        let messages: i64 =
            sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
                .bind(channel)
                .fetch_one(&self.su)
                .await
                .expect("count messages");
        let last_seq: i64 =
            sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
                .bind(channel)
                .fetch_one(&self.su)
                .await
                .expect("read last_seq");
        let outbox: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .expect("count outbox rows");
        Ledger {
            messages,
            last_seq,
            outbox,
        }
    }

    async fn messages_with_client_id(&self, client_msg_id: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar("SELECT id FROM message WHERE workspace_id = $1 AND client_msg_id = $2")
            .bind(self.ws)
            .bind(client_msg_id)
            .fetch_all(&self.su)
            .await
            .expect("find messages by client id")
    }

    async fn sent_via(&self, message: Uuid) -> Option<String> {
        sqlx::query_scalar("SELECT sent_via FROM message WHERE id = $1")
            .bind(message)
            .fetch_one(&self.su)
            .await
            .expect("read sent_via")
    }

    async fn marked_messages(&self) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND sent_via IS NOT NULL",
        )
        .bind(self.ws)
        .fetch_one(&self.su)
        .await
        .expect("count marked messages")
    }

    /// The `auth.dev_token.used` rows of one token, newest last.
    async fn used_rows(&self, token: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 AND via_token_id = $2 AND action = 'auth.dev_token.used' \
              ORDER BY created_at, id",
        )
        .bind(self.ws)
        .bind(token)
        .fetch_all(&self.su)
        .await
        .expect("read the used rows")
    }

    async fn last_used(&self, token: Uuid) -> bool {
        sqlx::query_scalar("SELECT last_used_at IS NOT NULL FROM token WHERE id = $1")
            .bind(token)
            .fetch_one(&self.su)
            .await
            .expect("last_used_at")
    }
}

/// 달무리 스튜디오 at work: the token holder, two colleagues and three channels.
struct Studio {
    w: World,
    /// 이도현 — a workspace **admin** (the fixed switch admits owner and admin only).
    holder: Person,
    colleague: Person,
    third: Person,
    /// The channel a restricted token lists (the holder, 박서연).
    a: Uuid,
    /// A channel the holder is in but a restricted token does not list (+ 최민수).
    b: Uuid,
    /// A channel the holder is **not** in (박서연, 최민수).
    c: Uuid,
}

async fn studio_with(shape: impl FnOnce(AppState) -> AppState) -> Studio {
    let w = World::with_state(shape).await;
    let holder = w.person("admin", "이도현").await;
    let colleague = w.person("member", "박서연").await;
    let third = w.person("member", "최민수").await;
    let a = w.room("omega-allowed", &[holder.id, colleague.id]).await;
    let b = w
        .room("alpha-other", &[holder.id, colleague.id, third.id])
        .await;
    let c = w.room("stranger-only", &[colleague.id, third.id]).await;
    Studio {
        w,
        holder,
        colleague,
        third,
        a,
        b,
        c,
    }
}

async fn studio() -> Studio {
    studio_with(|state| state).await
}

impl Studio {
    /// Two unread inbox items for the holder in `channel`: a quote of the holder's own message
    /// and an @mention, both from 박서연.
    async fn plant_unread(&self, channel: Uuid, tag: &str, minutes_ago: i64) {
        let own = self
            .w
            .say(
                channel,
                self.holder.id,
                &format!("{tag}-OWN"),
                Say {
                    minutes_ago: minutes_ago + 2,
                    ..Say::default()
                },
            )
            .await;
        self.w
            .say(
                channel,
                self.colleague.id,
                &format!("{tag}-QUOTE-REPLY"),
                Say {
                    reply_to: Some(own),
                    minutes_ago: minutes_ago + 1,
                    ..Say::default()
                },
            )
            .await;
        self.w
            .say(
                channel,
                self.colleague.id,
                &format!("@이도현 {tag}-MENTION"),
                Say {
                    mention: Some(self.holder.id),
                    minutes_ago,
                    ..Say::default()
                },
            )
            .await;
    }

    /// A card for the holder with every scope.
    async fn full_card(&self) -> String {
        self.w.card(self.holder.id, &DEV_SCOPES, None).await
    }
}

fn message_body(client_msg_id: Uuid, body: &str) -> Value {
    json!({"clientMsgId": client_msg_id, "body": body})
}

// ---------------------------------------------------------------------------
// R14 (a)(b) — the catalog a token sees
// ---------------------------------------------------------------------------

/// R14 (a)(b), over the wire in both eras: a token lists exactly the tools whose scope it carries;
/// every entry has the four hints matching its operation. A tool the token lacks
/// is answered like a name that does not exist; the server is `oort-me`; and no tool exists that
/// structures the workspace, decides an approval or proposes an action.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R14)"]
async fn tools_list_shows_exactly_the_tools_of_the_tokens_scopes_in_both_eras_and_annotates_them() {
    let _guard = test_lock().await;
    let s = studio().await;
    let all = [
        "oort_me_whoami",
        "oort_me_channels",
        "oort_me_read",
        "oort_me_post",
        "oort_me_inbox",
        "oort_me_search",
        "oort_me_dm_open",
        "oort_me_members",
        "oort_me_react",
        "oort_me_mark_read",
        "oort_me_inbox_mark_read",
        "oort_me_work_list",
        "oort_me_work_get",
        "oort_me_work_create",
        "oort_me_work_close",
        "oort_me_work_start",
        "oort_me_work_report",
        "oort_me_work_link",
    ];
    // Taking and handing on are a project's connection's (`work_item_report_pg` lists that one's).
    // D18: read marks and closing work cannot be undone.
    let writers = [
        "oort_me_post",
        "oort_me_dm_open",
        "oort_me_react",
        "oort_me_mark_read",
        "oort_me_inbox_mark_read",
        "oort_me_work_create",
        "oort_me_work_close",
        "oort_me_work_start",
        "oort_me_work_report",
        "oort_me_work_link",
    ];
    let read_only_tools = [
        "oort_me_whoami",
        "oort_me_channels",
        "oort_me_read",
        "oort_me_inbox",
    ];
    let full = s.w.card(s.holder.id, &DEV_SCOPES, None).await;
    let read_only = s.w.card(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    let identity_inbox =
        s.w.card(s.holder.id, &["dev:identity", "dev:inbox:read"], None)
            .await;

    for era in [Era::Legacy, Era::Modern] {
        for (token, expected) in [
            (&full, names(&all)),
            (&read_only, names(&read_only_tools)),
            (&identity_inbox, names(&["oort_me_whoami", "oort_me_inbox"])),
        ] {
            let listing = s.w.list(token, era).await;
            listing.expect(200);
            let listing = listing.json();
            assert_eq!(tool_names(&listing), expected);
            for tool in listing["result"]["tools"].as_array().expect("tools") {
                let name = tool["name"].as_str().expect("name");
                let hints = &tool["annotations"];
                for key in [
                    "readOnlyHint",
                    "destructiveHint",
                    "idempotentHint",
                    "openWorldHint",
                ] {
                    assert!(hints[key].is_boolean(), "{name}.{key}: {hints}");
                }
                assert_eq!(
                    hints["readOnlyHint"],
                    json!(!writers.contains(&name)),
                    "{name}"
                );
                assert_eq!(
                    hints["destructiveHint"],
                    json!(name.ends_with("mark_read") || name == "oort_me_work_close"),
                    "{name}"
                );
                assert_eq!(hints["idempotentHint"], json!(name != "oort_me_work_close"));
                assert_eq!(hints["openWorldHint"], json!(false), "{name}");
                assert_eq!(tool["inputSchema"]["additionalProperties"], json!(false));
            }
        }
    }

    // `serverInfo` names the human server in both eras.
    let discover =
        s.w.rpc(Some(&full), Era::Modern, "server/discover", json!({}))
            .await;
    let discover = discover.expect(200).json();
    assert_eq!(discover["result"]["serverInfo"]["name"], "oort-me");
    let initialize =
        s.w.rpc(
            Some(&full),
            Era::Legacy,
            "initialize",
            json!({
                "protocolVersion": LEGACY,
                "capabilities": {},
                "clientInfo": {"name": "conformance", "version": "1"}
            }),
        )
        .await;
    let initialize = initialize.expect(200).json();
    assert_eq!(initialize["result"]["serverInfo"]["name"], "oort-me");

    // ADR-0162 증보 12 EV2 ①: the event door is the Agent Port's. This server announces tools alone,
    // and to the token that carries every scope an event method is a method that does not exist.
    for first in [&discover, &initialize] {
        assert_eq!(
            first["result"]["capabilities"],
            json!({"tools": {"listChanged": false}})
        );
        assert_eq!(first["result"].get("supportedVersions"), None, "{first}");
    }
    for era in [Era::Legacy, Era::Modern] {
        let unknown = s.w.rpc(Some(&full), era, "zzz/unknown", json!({})).await;
        assert_eq!(unknown.json()["error"]["code"], -32601, "{unknown:?}");
        for method in ["events/list", "events/subscribe", "events/unsubscribe"] {
            let answer = s.w.rpc(Some(&full), era, method, json!({})).await;
            assert_eq!(answer, unknown, "{era:?} {method}");
        }
    }

    // A tool outside the token's scopes is an unknown tool — byte for byte — and runs nothing.
    let before = s.w.ledger(s.a).await;
    let send = json!({
        "channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "읽기만 토큰의 전송"
    });
    for era in [Era::Legacy, Era::Modern] {
        let denied =
            s.w.call_in(&read_only, era, "oort_me_post", send.clone())
                .await;
        let unknown =
            s.w.call_in(&read_only, era, "oort_me_nothing", send.clone())
                .await;
        assert_eq!(denied.status, 400, "{denied:?}");
        assert_eq!(denied.json()["error"]["code"], -32602);
        assert_eq!(
            denied, unknown,
            "an outside tool answers like an unknown tool"
        );
    }
    assert_eq!(
        s.w.ledger(s.a).await,
        before,
        "the refused send stored nothing"
    );
    // The control: the token that carries the scope reaches the very same tool.
    let sent = s.w.tool(&full, "oort_me_post", send).await;
    assert!(!sent.is_error, "{sent:?}");
    assert_eq!(s.w.ledger(s.a).await.messages, before.messages + 1);
}

// ---------------------------------------------------------------------------
// R14 (d) — a tool is its REST row
// ---------------------------------------------------------------------------

fn without(mut value: Value, key: &str) -> Value {
    value.as_object_mut().expect("an object").remove(key);
    value
}

/// R14 (d): for the same token, each tool's `structuredContent` equals the body of the REST row it
/// wraps — `whoami` (but the use clock), the channel list, history with `limit`/`before`/`after`,
/// a thread with `limit`/`cursor`, the inbox with `filter`/`limit`/`cursor` — and the inbox carries
/// no approval card although the workspace has one pending (the session's own inbox shows it).
/// `post` equals the REST send's echo of the same `clientMsgId`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R14)"]
async fn each_tool_answers_with_the_body_of_the_rest_row_it_wraps() {
    let _guard = test_lock().await;
    let s = studio().await;
    let bot = seed_managed_agent(&s.w.su, s.w.ws, s.holder.id, "reviewbot")
        .await
        .id;
    // History in A, a thread in A (a root and three replies), unread items and a pending card.
    s.w.say(
        s.a,
        s.colleague.id,
        "첫 메시지",
        Say {
            minutes_ago: 60,
            ..Say::default()
        },
    )
    .await;
    for index in 0..4 {
        s.w.say(
            s.a,
            s.colleague.id,
            &format!("이어지는 메시지 {index}"),
            Say {
                minutes_ago: 50 - index,
                ..Say::default()
            },
        )
        .await;
    }
    let root =
        s.w.say(
            s.a,
            s.colleague.id,
            "스레드 뿌리",
            Say {
                minutes_ago: 40,
                ..Say::default()
            },
        )
        .await;
    for index in 0..3 {
        s.w.say(
            s.a,
            s.third.id,
            &format!("스레드 답글 {index}"),
            Say {
                root: Some(root),
                minutes_ago: 30 - index,
                ..Say::default()
            },
        )
        .await;
    }
    s.plant_unread(s.a, "ALPHA", 10).await;
    s.plant_unread(s.b, "BRAVO", 5).await;
    s.w.pending_approval(s.a, bot, "NOTE-IN-A").await;
    let token = s.full_card().await;

    // The control for the inbox claim: the holder's own session sees the pending card.
    let session_inbox = s.w.get(&s.holder.jwt, "inbox").await.expect(200).json();
    assert_eq!(
        session_inbox["approvalsPending"].as_array().map(Vec::len),
        Some(1),
        "the card is pending and a session sees it: {session_inbox}"
    );

    // whoami — but the use clock, which differs between any two calls.
    let rest_self = s.w.get(&token, "dev-access/self").await.expect(200).json();
    let tool_self = s.w.tool(&token, "oort_me_whoami", json!({})).await;
    assert!(!tool_self.is_error);
    assert_eq!(
        without(tool_self.structured, "lastUsedAtMs"),
        without(rest_self, "lastUsedAtMs")
    );

    // the channel list, with and without `limit`
    for (arguments, query) in [(json!({}), ""), (json!({"limit": 1}), "?limit=1")] {
        let rest =
            s.w.get(&token, &format!("channels{query}"))
                .await
                .expect(200)
                .json();
        let tool = s.w.tool(&token, "oort_me_channels", arguments).await;
        assert!(!tool.is_error);
        assert_eq!(tool.structured, rest, "channels{query}");
    }

    // history
    let page =
        s.w.get(&token, &format!("channels/{}/messages?limit=3", s.a))
            .await
            .expect(200)
            .json();
    let next_before = page["nextBefore"].as_i64().expect("a page boundary");
    let history = [
        (json!({"channelId": s.a}), String::new()),
        (
            json!({"channelId": s.a, "limit": 3}),
            "?limit=3".to_string(),
        ),
        (
            json!({"channelId": s.a, "limit": 3, "before": next_before}),
            format!("?limit=3&before={next_before}"),
        ),
        (
            json!({"channelId": s.a, "after": 2, "limit": 2}),
            "?after=2&limit=2".to_string(),
        ),
        (
            json!({"channelId": s.a, "before": null, "after": null, "cursor": null}),
            String::new(),
        ),
    ];
    for (arguments, query) in history {
        let rest =
            s.w.get(&token, &format!("channels/{}/messages{query}", s.a))
                .await
                .expect(200)
                .json();
        let tool = s.w.tool(&token, "oort_me_read", arguments).await;
        assert!(!tool.is_error, "{tool:?}");
        assert_eq!(tool.structured, rest, "history{query}");
    }
    assert!(
        page["messages"].as_array().is_some_and(|m| !m.is_empty()),
        "the history is not empty: {page}"
    );

    // a thread
    let page =
        s.w.get(
            &token,
            &format!("channels/{}/messages/{root}/replies?limit=2", s.a),
        )
        .await
        .expect(200)
        .json();
    let next_cursor = page["nextCursor"]
        .as_i64()
        .expect("a thread has a second page");
    let threads = [
        (
            json!({"channelId": s.a, "threadRootId": root}),
            String::new(),
        ),
        (
            json!({"channelId": s.a, "threadRootId": root, "limit": 2}),
            "?limit=2".to_string(),
        ),
        (
            json!({"channelId": s.a, "threadRootId": root, "limit": 2, "cursor": next_cursor}),
            format!("?limit=2&cursor={next_cursor}"),
        ),
    ];
    for (arguments, query) in threads {
        let rest =
            s.w.get(
                &token,
                &format!("channels/{}/messages/{root}/replies{query}", s.a),
            )
            .await
            .expect(200)
            .json();
        let tool = s.w.tool(&token, "oort_me_read", arguments).await;
        assert!(!tool.is_error, "{tool:?}");
        assert_eq!(tool.structured, rest, "replies{query}");
    }
    // arguments that belong to the other mode are refused, not guessed at
    for arguments in [
        json!({"channelId": s.a, "cursor": 1}),
        json!({"channelId": s.a, "threadRootId": root, "before": 5}),
        json!({"channelId": s.a, "threadRootId": root, "after": 1}),
    ] {
        let refused = s.w.call(&token, "oort_me_read", arguments).await;
        assert_eq!(refused.status, 400, "{refused:?}");
        assert_eq!(refused.json()["error"]["code"], -32602);
    }

    // the inbox: filter, limit, cursor — and never an approval card
    let first_page = s.w.get(&token, "inbox?limit=2").await.expect(200).json();
    assert_eq!(first_page["approvalsPending"], json!([]));
    let cursor = first_page["nextCursor"]
        .as_str()
        .expect("an inbox cursor")
        .to_string();
    let inboxes = [
        (json!({}), String::new()),
        (json!({"limit": 2}), "?limit=2".to_string()),
        (
            json!({"limit": 2, "cursor": cursor}),
            format!("?limit=2&cursor={cursor}"),
        ),
        (json!({"filter": "mention"}), "?filter=mention".to_string()),
        (
            json!({"filter": "all", "limit": 1}),
            "?filter=all&limit=1".to_string(),
        ),
    ];
    for (arguments, query) in inboxes {
        let rest =
            s.w.get(&token, &format!("inbox{query}"))
                .await
                .expect(200)
                .json();
        let tool = s.w.tool(&token, "oort_me_inbox", arguments).await;
        assert!(!tool.is_error, "{tool:?}");
        assert_eq!(tool.structured, rest, "inbox{query}");
        assert_eq!(tool.structured["approvalsPending"], json!([]));
    }
    assert!(
        s.w.tool(&token, "oort_me_inbox", json!({}))
            .await
            .structured["items"]
            .as_array()
            .is_some_and(|items| items.len() >= 4),
        "the inbox has items to compare"
    );

    // post: the REST send, then the tool with the same clientMsgId and body, is one message and
    // the same echo; a fresh id is a new message the REST history then shows as sent from the
    // command line.
    let client = Uuid::new_v4();
    let rest_echo =
        s.w.rest_send(&token, s.a, &message_body(client, "같은 전송"))
            .await
            .expect(201)
            .json();
    let tool_echo =
        s.w.tool(
            &token,
            "oort_me_post",
            json!({"channelId": s.a, "clientMsgId": client, "body": "같은 전송"}),
        )
        .await;
    assert!(!tool_echo.is_error, "{tool_echo:?}");
    assert_eq!(
        tool_echo.structured, rest_echo,
        "a retried send is the same message"
    );
    assert_eq!(s.w.messages_with_client_id(client).await.len(), 1);
    assert_eq!(rest_echo["sentVia"], "dev");
}

// ---------------------------------------------------------------------------
// R14 (d) · R11 — the channel restriction through every tool
// ---------------------------------------------------------------------------

/// R14 (d) · R11: a token restricted to channel A. Through the tools, B (the holder's channel the
/// token does not list), C (a channel the holder is not in) and a channel that does not exist are
/// refused with the REST row's one answer — read, thread and post — and a refused send leaves the
/// ledger as it was. The list shows A alone; the inbox counts and lists A's items alone and carries
/// no card; and a channel the person has left is refused even though it is listed.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R11)"]
async fn a_restricted_token_reaches_the_same_channels_through_every_tool_as_through_the_rest_rows()
{
    let _guard = test_lock().await;
    let s = studio().await;
    let bot = seed_managed_agent(&s.w.su, s.w.ws, s.holder.id, "reviewbot")
        .await
        .id;
    let root_in_b =
        s.w.say(s.b, s.colleague.id, "B의 스레드 뿌리", Say::default())
            .await;
    s.plant_unread(s.a, "ALPHA", 10).await;
    s.plant_unread(s.b, "BRAVO", 5).await;
    s.w.pending_approval(s.b, bot, "NOTE-IN-B").await;
    let token =
        s.w.card(s.holder.id, &RESTRICTABLE_SCOPES, Some(&[s.a]))
            .await;
    let unrestricted = s.full_card().await;
    let nowhere = Uuid::new_v4();

    // the control: the listed channel works, through every tool
    for (tool, arguments) in [
        ("oort_me_read", json!({"channelId": s.a})),
        (
            "oort_me_post",
            json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "허용된 채널"}),
        ),
    ] {
        let ok = s.w.tool(&token, tool, arguments).await;
        assert!(!ok.is_error, "{tool}: {ok:?}");
    }

    // read, thread and post outside the list: the REST row's refusal, whatever the reason
    let before_b = s.w.ledger(s.b).await;
    let before_c = s.w.ledger(s.c).await;
    for outside in [s.b, s.c, nowhere] {
        let rest_history =
            s.w.get(&token, &format!("channels/{outside}/messages"))
                .await;
        assert_eq!(rest_history.status, 403, "{rest_history:?}");
        assert_eq!(
            rest_history.json(),
            json!({"error": {"message": NOT_A_MEMBER}})
        );
        let expected = refusal_of(&rest_history);

        let read =
            s.w.tool(&token, "oort_me_read", json!({"channelId": outside}))
                .await;
        assert!(read.is_error, "{read:?}");
        assert_eq!(read.structured, expected, "history of {outside}");

        let rest_thread =
            s.w.get(
                &token,
                &format!("channels/{outside}/messages/{root_in_b}/replies"),
            )
            .await;
        let thread =
            s.w.tool(
                &token,
                "oort_me_read",
                json!({"channelId": outside, "threadRootId": root_in_b}),
            )
            .await;
        assert!(thread.is_error, "{thread:?}");
        assert_eq!(
            thread.structured,
            refusal_of(&rest_thread),
            "thread in {outside}"
        );
        assert_eq!(
            thread.structured, expected,
            "a thread says no more than a history"
        );

        let client = Uuid::new_v4();
        let rest_send =
            s.w.rest_send(&token, outside, &message_body(client, "밖으로"))
                .await;
        let send =
            s.w.tool(
                &token,
                "oort_me_post",
                json!({"channelId": outside, "clientMsgId": client, "body": "밖으로"}),
            )
            .await;
        assert!(send.is_error, "{send:?}");
        assert_eq!(send.structured, refusal_of(&rest_send), "send to {outside}");
        assert_eq!(send.structured, expected, "a send says no more than a read");
        assert!(
            s.w.messages_with_client_id(client).await.is_empty(),
            "nothing stored for {outside}"
        );
    }
    assert_eq!(s.w.ledger(s.b).await, before_b, "B is as it was");
    assert_eq!(s.w.ledger(s.c).await, before_c, "C is as it was");

    // the list and the inbox: A alone, as the REST rows give them, and no card
    let channels = s.w.tool(&token, "oort_me_channels", json!({})).await;
    let listed: Vec<String> = channels.structured["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .map(|channel| channel["id"].as_str().expect("id").to_string())
        .collect();
    assert_eq!(listed, vec![s.a.to_string()]);
    let all_channels = s.w.tool(&unrestricted, "oort_me_channels", json!({})).await;
    assert_eq!(
        all_channels.structured["channels"].as_array().map(Vec::len),
        Some(2),
        "the unrestricted token lists A and B (not C): the control"
    );

    let inbox = s.w.tool(&token, "oort_me_inbox", json!({})).await;
    let wide = s.w.tool(&unrestricted, "oort_me_inbox", json!({})).await;
    assert_eq!(inbox.structured["approvalsPending"], json!([]));
    assert_eq!(wide.structured["approvalsPending"], json!([]));
    let text = inbox.structured.to_string();
    assert!(text.contains("ALPHA"), "A's items are there: {text}");
    assert!(!text.contains("BRAVO"), "B's items are not: {text}");
    assert!(!text.contains("NOTE-IN-B"));
    assert!(
        wide.structured.to_string().contains("BRAVO"),
        "the unrestricted token sees B's items: the control"
    );
    assert!(
        inbox.structured["unreadCount"].as_i64() < wide.structured["unreadCount"].as_i64(),
        "the count covers only A: {} vs {}",
        inbox.structured["unreadCount"],
        wide.structured["unreadCount"]
    );
    // …and it is the REST row's own answer for the same token
    let rest_inbox = s.w.get(&token, "inbox").await.expect(200).json();
    assert_eq!(inbox.structured, rest_inbox);

    // today's membership: leaving the listed channel closes it through the tools too
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(s.a)
        .bind(s.holder.id)
        .execute(&s.w.su)
        .await
        .expect("the holder leaves A");
    let rest_left = s.w.get(&token, &format!("channels/{}/messages", s.a)).await;
    assert_eq!(rest_left.status, 403);
    let left =
        s.w.tool(&token, "oort_me_read", json!({"channelId": s.a}))
            .await;
    assert!(left.is_error);
    assert_eq!(left.structured, refusal_of(&rest_left));
}

// ---------------------------------------------------------------------------
// R12 via MCP — the send
// ---------------------------------------------------------------------------

/// R12 through the tool: a post is sent as the person, `sent_via = 'dev'` in the row and `sentVia`
/// in the echo; a retry lands once; a thread reply works; the same text from the holder's session is
/// unmarked (so the mark follows the credential); and every key outside the five — each of the REST
/// body gate's refusals and the mark's own names — is refused as invalid arguments with nothing
/// stored.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R12)"]
async fn a_post_is_sent_as_the_person_marked_dev_stored_once_and_carries_nothing_else() {
    let _guard = test_lock().await;
    let s = studio().await;
    let token = s.full_card().await;
    let root =
        s.w.say(s.a, s.colleague.id, "스레드 뿌리", Say::default())
            .await;

    let client = Uuid::new_v4();
    let arguments =
        json!({"channelId": s.a, "clientMsgId": client, "body": "명령줄에서 보낸 안녕하세요"});
    let sent = s.w.tool(&token, "oort_me_post", arguments.clone()).await;
    assert!(!sent.is_error, "{sent:?}");
    assert_eq!(sent.structured["authorMemberId"], json!(s.holder.id));
    assert_eq!(sent.structured["body"], "명령줄에서 보낸 안녕하세요");
    assert_eq!(sent.structured["sentVia"], "dev");
    let message: Uuid = sent.structured["id"]
        .as_str()
        .expect("an id")
        .parse()
        .expect("a uuid");
    assert_eq!(s.w.sent_via(message).await.as_deref(), Some("dev"));

    // a retry is the same message, stored once
    let retry = s.w.tool(&token, "oort_me_post", arguments).await;
    assert_eq!(retry.structured, sent.structured);
    assert_eq!(s.w.messages_with_client_id(client).await, vec![message]);

    // a thread reply
    let reply_client = Uuid::new_v4();
    let reply = s.w.tool(&token, "oort_me_post", json!({
        "channelId": s.a, "clientMsgId": reply_client, "body": "스레드 답글", "rootId": root, "replyToId": null
    })).await;
    assert!(!reply.is_error, "{reply:?}");
    assert_eq!(reply.structured["rootId"], json!(root));
    assert_eq!(reply.structured["sentVia"], "dev");

    // the same text from the holder's own session: not marked
    let session_client = Uuid::new_v4();
    let echo =
        s.w.rest_send(
            &s.holder.jwt,
            s.a,
            &message_body(session_client, "세션에서 보낸 안녕하세요"),
        )
        .await
        .expect(201)
        .json();
    assert!(echo.get("sentVia").is_none(), "{echo}");
    let session_message = s.w.messages_with_client_id(session_client).await;
    assert_eq!(session_message.len(), 1);
    assert_eq!(s.w.sent_via(session_message[0]).await, None);

    // nothing but the five keys: each REST-body-gate key and the mark's own names are refused
    let ledger = s.w.ledger(s.a).await;
    let marked = s.w.marked_messages().await;
    let valid = json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "허용 밖 키"});
    for (key, value) in [
        ("props", json!({"momo.sent_via": "dev"})),
        ("runId", json!(Uuid::new_v4())),
        ("attachmentIds", json!([Uuid::new_v4()])),
        ("routing", json!({"model": "x"})),
        ("signature", json!("c2ln")),
        ("stream", json!({"rev": 0, "streaming": true})),
        (
            "harnessRefine",
            json!({"refinementId": "r", "trigger": "command", "scope": "workspace"}),
        ),
        ("apps", json!(["com.momo.plugins.gmail"])),
        ("type", json!("text")),
        ("sentVia", json!("dev")),
        ("sent_via", json!("dev")),
        ("authorMemberId", json!(s.third.id)),
    ] {
        let mut arguments = valid.clone();
        arguments[key] = value;
        let refused = s.w.call(&token, "oort_me_post", arguments).await;
        assert_eq!(refused.status, 400, "{key}: {refused:?}");
        assert_eq!(refused.json()["error"]["code"], -32602, "{key}");
    }
    for (what, arguments) in [
        (
            "an empty body",
            json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": ""}),
        ),
        (
            "no body",
            json!({"channelId": s.a, "clientMsgId": Uuid::new_v4()}),
        ),
        ("no clientMsgId", json!({"channelId": s.a, "body": "x"})),
        (
            "a body of 8001 bytes",
            json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "a".repeat(8001)}),
        ),
        (
            "a channel that is not a uuid",
            json!({"channelId": "general", "clientMsgId": Uuid::new_v4(), "body": "x"}),
        ),
    ] {
        let refused = s.w.call(&token, "oort_me_post", arguments).await;
        assert_eq!(refused.status, 400, "{what}: {refused:?}");
    }
    assert_eq!(
        s.w.ledger(s.a).await,
        ledger,
        "no refused call stored or counted anything"
    );
    assert_eq!(s.w.marked_messages().await, marked);

    // a thread root that does not exist is the REST row's own coded refusal
    let ghost = Uuid::new_v4();
    let rest =
        s.w.rest_send(
            &token,
            s.a,
            &json!({"clientMsgId": Uuid::new_v4(), "body": "x", "rootId": ghost}),
        )
        .await;
    let tool =
        s.w.tool(
            &token,
            "oort_me_post",
            json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "x", "rootId": ghost}),
        )
        .await;
    assert!(tool.is_error, "{tool:?}");
    assert_eq!(tool.structured, refusal_of(&rest));
}

// ---------------------------------------------------------------------------
// R13 via MCP — the budgets
// ---------------------------------------------------------------------------

fn budgets(per_token: u32, per_member: u32, write: u32) -> DevAccessConfig {
    DevAccessConfig {
        window_seconds: 60,
        per_token_limit: per_token,
        per_member_limit: per_member,
        write_per_token_limit: write,
        search_per_token_limit: 20,
    }
}

async fn audit_rows_of(w: &World, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2")
        .bind(w.ws)
        .bind(action)
        .fetch_one(&w.su)
        .await
        .expect("count audit rows")
}

/// R13 through the tool. (1) The token's **send budget** is the counter the REST row spends: two
/// REST sends and one post exhaust a budget of three, and then a post and a REST send are both 429s
/// with a whole-second `Retry-After` — the post's body is the JSON-RPC rate-limit error — while a
/// read tool is still served and exactly three messages are stored. (2) The member's **send
/// budget** (the one `POST …/messages` wears as a route layer) is shared the same way between the
/// holder's session and the tool, and its first denial leaves one audit row. (3) The door's
/// per-token budget counts MCP POSTs: the fifth call of a budget of four is a 429 that writes no
/// `used` row.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R13)"]
async fn the_send_budgets_are_the_rest_rows_budgets_not_a_second_set() {
    let _guard = test_lock().await;

    // (1) the token's send budget
    {
        let s = studio_with(|state| state.with_dev_access(budgets(1000, 1000, 3))).await;
        let token = s.full_card().await;
        let mut sent = Vec::new();
        for index in 0..2 {
            let client = Uuid::new_v4();
            s.w.rest_send(&token, s.a, &message_body(client, &format!("REST {index}")))
                .await
                .expect(201);
            sent.push(client);
        }
        let third = Uuid::new_v4();
        let ok =
            s.w.tool(
                &token,
                "oort_me_post",
                json!({"channelId": s.a, "clientMsgId": third, "body": "MCP 3"}),
            )
            .await;
        assert!(!ok.is_error, "{ok:?}");
        sent.push(third);

        let over =
            s.w.call(
                &token,
                "oort_me_post",
                json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "MCP 4"}),
            )
            .await;
        over.expect(429);
        assert!((1..=60).contains(&over.retry_after()), "{over:?}");
        assert_eq!(
            over.json(),
            json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32029, "message": "rate limit exceeded"}})
        );
        let rest_over =
            s.w.rest_send(&token, s.a, &message_body(Uuid::new_v4(), "REST 5"))
                .await;
        rest_over.expect(429);
        assert!((1..=60).contains(&rest_over.retry_after()));
        // reads are not sends: the same token is still served
        let read = s.w.tool(&token, "oort_me_channels", json!({})).await;
        assert!(!read.is_error);
        assert_eq!(
            s.w.ledger(s.a).await.messages,
            3,
            "exactly the three admitted sends are stored"
        );
        for client in sent {
            assert_eq!(s.w.messages_with_client_id(client).await.len(), 1);
        }
    }

    // (2) the member's send budget, shared with the holder's own session
    {
        let s = studio_with(|state| {
            state.with_rate_limit(RateLimitConfig {
                message_send_per_member_limit: 2,
                ..RateLimitConfig::default()
            })
        })
        .await;
        let token = s.full_card().await;
        s.w.rest_send(&s.holder.jwt, s.a, &message_body(Uuid::new_v4(), "세션 1"))
            .await
            .expect(201);
        let ok =
            s.w.tool(
                &token,
                "oort_me_post",
                json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "MCP 2"}),
            )
            .await;
        assert!(!ok.is_error, "{ok:?}");
        assert_eq!(audit_rows_of(&s.w, "rate_limit.exceeded").await, 0);

        let over =
            s.w.call(
                &token,
                "oort_me_post",
                json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "MCP 3"}),
            )
            .await;
        over.expect(429);
        assert!((1..=60).contains(&over.retry_after()), "{over:?}");
        assert_eq!(over.json()["error"]["code"], -32029);
        let session_over =
            s.w.rest_send(&s.holder.jwt, s.a, &message_body(Uuid::new_v4(), "세션 3"))
                .await;
        session_over.expect(429);
        assert_eq!(s.w.ledger(s.a).await.messages, 2, "two sends, shared");
        assert_eq!(
            audit_rows_of(&s.w, "rate_limit.exceeded").await,
            1,
            "the first denial of the burst is audited once, as the REST row audits it"
        );
        let read =
            s.w.tool(&token, "oort_me_read", json!({"channelId": s.a}))
                .await;
        assert!(!read.is_error, "a read spends no send budget");
    }

    // (3) the door's per-token budget counts MCP POSTs, and a 429 writes nothing
    {
        let s = studio_with(|state| state.with_dev_access(budgets(4, 1000, 30))).await;
        let (id, token) = s.w.card_row(s.holder.id, &DEV_SCOPES, None).await;
        for _ in 0..4 {
            s.w.list(&token, Era::Legacy).await.expect(200);
        }
        let over = s.w.list(&token, Era::Legacy).await;
        over.expect(429);
        assert!((1..=60).contains(&over.retry_after()), "{over:?}");
        assert_eq!(
            over.json(),
            json!({"error": {"message": "rate limit exceeded"}})
        );
        assert_eq!(s.w.used_rows(id).await.len(), 4, "the 429 is not a use");
        assert!(s.w.last_used(id).await);
    }
}

// ---------------------------------------------------------------------------
// R14 (e) — only a POST; the Origin
// ---------------------------------------------------------------------------

/// R14 (e): every other method on the route is not a 200 — a developer token gets the closed
/// table's 403 `dev_route_not_allowed` (HEAD with no body), a session JWT and no credential a 401 —
/// while the POST of the same token works. An `Origin` the operator did not name is a 403 with no
/// body before anything is spent: no `used` row, no `last_used_at`, and the budget of one call is
/// still there for the next request.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R14)"]
async fn only_a_post_is_answered_and_a_foreign_origin_is_refused_before_anything_is_spent() {
    let _guard = test_lock().await;

    let s = studio().await;
    let token = s.full_card().await;
    let url = format!("{}/v1/mcp/me", s.w.base);
    for method in [
        Method::GET,
        Method::DELETE,
        Method::PUT,
        Method::PATCH,
        Method::HEAD,
        Method::OPTIONS,
    ] {
        let with_token =
            s.w.send_request(s.w.http.request(method.clone(), &url).bearer_auth(&token))
                .await;
        assert_eq!(with_token.status, 403, "{method}: {with_token:?}");
        if method != Method::HEAD {
            assert_eq!(
                with_token.json(),
                json!({"error": {"message": "developer token is not allowed for this route", "code": "dev_route_not_allowed"}}),
                "{method}"
            );
        }
        let with_session =
            s.w.send_request(
                s.w.http
                    .request(method.clone(), &url)
                    .bearer_auth(&s.holder.jwt),
            )
            .await;
        assert_eq!(with_session.status, 401, "{method}: {with_session:?}");
        let without =
            s.w.send_request(s.w.http.request(method.clone(), &url))
                .await;
        assert_eq!(without.status, 401, "{method}: {without:?}");
    }
    // the control: the POST of the same token on the same route
    s.w.list(&token, Era::Modern).await.expect(200);

    // a foreign Origin: refused first, spending nothing
    let s = studio_with(|state| state.with_dev_access(budgets(1, 1000, 30))).await;
    let (id, token) = s.w.card_row(s.holder.id, &DEV_SCOPES, None).await;
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}});
    let post = |origin: Option<&'static str>| {
        let mut request =
            s.w.http
                .post(format!("{}/v1/mcp/me", s.w.base))
                .bearer_auth(&token)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", LEGACY)
                .header("mcp-method", "tools/list")
                .json(&body);
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        s.w.send_request(request)
    };
    for origin in ["https://evil.example", "null", "http://localhost:3000"] {
        let refused = post(Some(origin)).await;
        assert_eq!(refused.status, 403, "{origin}: {refused:?}");
        assert!(refused.body.is_empty(), "{origin}: no body to learn from");
        assert_eq!(refused.header("cache-control"), Some("private, no-store"));
    }
    assert!(
        s.w.used_rows(id).await.is_empty(),
        "a refused Origin is not a use"
    );
    assert!(!s.w.last_used(id).await, "…and touches nothing");
    // the budget of one call is untouched: the next call is served, the one after is a 429
    post(None).await.expect(200);
    post(None).await.expect(429);
}

// ---------------------------------------------------------------------------
// the transport
// ---------------------------------------------------------------------------

/// The route's wire discipline is the Agent Port's: no query string, one `Content-Type`, a 64 KiB
/// body, one JSON object (no batch), an `Accept` that names JSON; answers are `private, no-store`
/// and never echo an `Mcp-Session-Id`; and a valid token anywhere but `Authorization` is no
/// credential.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 D5)"]
async fn the_transport_is_bounded_stateless_and_private() {
    let _guard = test_lock().await;
    let s = studio().await;
    let token = s.full_card().await;
    let url = format!("{}/v1/mcp/me", s.w.base);
    let list = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}});
    let base = |bearer: bool| {
        let mut request =
            s.w.http
                .post(&url)
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", LEGACY)
                .header("mcp-method", "tools/list");
        if bearer {
            request = request.bearer_auth(&token);
        }
        request
    };

    // the control, and what an answer carries
    let ok =
        s.w.send_request(
            base(true)
                .header("content-type", "application/json")
                .header("mcp-session-id", "attacker-chosen")
                .body(list.to_string()),
        )
        .await;
    ok.expect(200);
    assert_eq!(ok.header("cache-control"), Some("private, no-store"));
    assert!(ok.header("mcp-session-id").is_none(), "{ok:?}");

    // a query string is refused (a token never travels there)
    let query =
        s.w.send_request(
            s.w.http
                .post(format!("{url}?x=1"))
                .bearer_auth(&token)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", LEGACY)
                .header("mcp-method", "tools/list")
                .body(list.to_string()),
        )
        .await;
    query.expect(400);
    assert_eq!(query.json()["error"]["code"], -32600);

    // …and a token that is only in the query is no credential at all
    let only_query =
        s.w.send_request(
            s.w.http
                .post(format!("{url}?access_token={token}"))
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(list.to_string()),
        )
        .await;
    assert_eq!(only_query.status, 401, "{only_query:?}");

    // two Content-Type headers
    let two_types =
        s.w.send_request(
            base(true)
                .header("content-type", "application/json")
                .header("content-type", "application/json; charset=utf-8")
                .body(list.to_string()),
        )
        .await;
    two_types.expect(400);

    // a body over the 64 KiB bound
    let huge =
        s.w.send_request(
            base(true)
                .header("content-type", "application/json")
                .body(vec![b' '; 64 * 1024 + 1]),
        )
        .await;
    huge.expect(413);
    assert_eq!(huge.json()["error"]["code"], -32600);

    // a batch is not an object
    let batch =
        s.w.send_request(
            base(true)
                .header("content-type", "application/json")
                .body(format!("[{list}]")),
        )
        .await;
    batch.expect(400);
    assert_eq!(batch.json()["error"]["code"], -32600);

    // content types the contract does not take
    let text =
        s.w.send_request(
            base(true)
                .header("content-type", "text/plain")
                .body(list.to_string()),
        )
        .await;
    text.expect(415);
    // answers are JSON: whoever reads that is answered, whoever does not is told so
    for (accept, status) in [("application/json", 200), ("text/event-stream", 406)] {
        let answer =
            s.w.send_request(
                s.w.http
                    .post(&url)
                    .bearer_auth(&token)
                    .header("content-type", "application/json")
                    .header("accept", accept)
                    .header("mcp-protocol-version", LEGACY)
                    .header("mcp-method", "tools/list")
                    .body(list.to_string()),
            )
            .await;
        answer.expect(status);
    }
}

// ---------------------------------------------------------------------------
// R15 via MCP — what the door writes
// ---------------------------------------------------------------------------

/// R15 through the route: each admitted POST leaves exactly one `auth.dev_token.used` row whose
/// `detail` is the closed vocabulary with the route **template** `/v1/mcp/me`; and nothing the tools
/// carried — the text of a sent message, a channel id, the token — is in any audit row of the
/// workspace.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R15)"]
async fn an_admitted_call_leaves_one_used_row_for_the_template_and_no_tool_content() {
    let _guard = test_lock().await;
    let s = studio().await;
    let (id, token) = s.w.card_row(s.holder.id, &DEV_SCOPES, None).await;
    let secret_text = "MARKER-달무리-7c1e-본문";

    s.w.list(&token, Era::Legacy).await.expect(200);
    let read =
        s.w.tool(&token, "oort_me_read", json!({"channelId": s.a}))
            .await;
    assert!(!read.is_error);
    let sent =
        s.w.tool(
            &token,
            "oort_me_post",
            json!({
                "channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": secret_text
            }),
        )
        .await;
    assert!(!sent.is_error, "{sent:?}");

    let rows = s.w.used_rows(id).await;
    assert_eq!(rows.len(), 3, "one row per admitted POST: {rows:?}");
    for row in &rows {
        assert_eq!(
            row,
            &json!({
                "schema": "momo.dev_token.use.v1",
                "method": "POST",
                "route": "/v1/mcp/me",
                "required_scope": "dev:identity",
                "granted": true,
            })
        );
    }
    // nothing the tools carried reached any audit row of the workspace
    let everything: String = sqlx::query_scalar(
        "SELECT coalesce(string_agg(action || ' ' || coalesce(detail::text, '') || ' ' || \
                                    coalesce(target_type, ''), E'\\n'), '') \
           FROM audit_log WHERE workspace_id = $1",
    )
    .bind(s.w.ws)
    .fetch_one(&s.w.su)
    .await
    .expect("the audit text");
    // The scanner can see: the rows it reads hold the door's own words (so an empty or blind
    // read would not pass for "nothing leaked").
    assert!(
        everything.contains("auth.dev_token.used") && everything.contains("/v1/mcp/me"),
        "the audit scan read nothing: {everything:?}"
    );
    for forbidden in [
        secret_text.to_string(),
        s.a.to_string(),
        token.clone(),
        token.rsplit('.').next().expect("a secret").to_string(),
    ] {
        assert!(
            !everything.contains(&forbidden),
            "the audit holds {forbidden:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// the door's per-request judgement, through the route
// ---------------------------------------------------------------------------

/// D3 · D7 through the MCP route: a card that was revoked is the unknown-token 401 (the same bytes
/// as a string nobody knows) on the next call, and a holder whose role the fixed switch no longer
/// admits gets 403 `dev_access_denied` on the next call — the route caches no admission.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 D3)"]
async fn the_door_judges_revocation_and_the_role_policy_on_every_mcp_call() {
    let _guard = test_lock().await;
    let s = studio().await;
    let (id, token) = s.w.card_row(s.holder.id, &DEV_SCOPES, None).await;
    let unknown = s.w.list("not-a-token", Era::Legacy).await;
    assert_eq!(unknown.status, 401);

    s.w.tool(&token, "oort_me_whoami", json!({})).await;
    sqlx::query("UPDATE token SET revoked_at = now() WHERE id = $1")
        .bind(id)
        .execute(&s.w.su)
        .await
        .expect("revoke the card");
    let revoked = s.w.list(&token, Era::Legacy).await;
    assert_eq!(revoked, unknown, "a revoked card is an unknown string");
    assert_eq!(s.w.call(&token, "oort_me_whoami", json!({})).await, unknown);

    // a live card, then the holder is demoted to a member under `admins` (owner and admin only;
    // nothing stored admits a member, ADR-0216 증보 D13)
    sqlx::query(
        "INSERT INTO workspace_dev_access_policy (workspace_id, policy) VALUES ($1, 'admins') \
         ON CONFLICT (workspace_id) DO UPDATE SET policy = EXCLUDED.policy",
    )
    .bind(s.w.ws)
    .execute(&s.w.su)
    .await
    .expect("store the switch");
    let live = s.w.card(s.holder.id, &DEV_SCOPES, None).await;
    s.w.list(&live, Era::Legacy).await.expect(200);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.w.ws)
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("demote the holder");
    let denied = s.w.list(&live, Era::Legacy).await;
    assert_eq!(denied.status, 403, "{denied:?}");
    assert_eq!(denied.json()["error"]["code"], "dev_access_denied");
    let denied_call =
        s.w.call(
            &live,
            "oort_me_post",
            json!({
                "channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "강등 뒤의 전송"
            }),
        )
        .await;
    assert_eq!(denied_call.status, 403);
    assert_eq!(
        s.w.ledger(s.a).await.messages,
        0,
        "a demoted holder's tool sends nothing"
    );
}

// ---------------------------------------------------------------------------
// #5787 — Claude Code straight at the door, with the `clientInfo` it really sends
// ---------------------------------------------------------------------------

/// #5787 · ADR-0216 증보 2026-11-14 through the route. Claude Code connects to `/v1/mcp/me` over
/// HTTP (the settings card's `.mcp.json`) with a `clientInfo` that carries `description` and
/// `websiteUrl` beside the three keys the door reads; before #5787 its `initialize` was a 400. The
/// whole handshake it sends is admitted, every answer is the one the three-key `clientInfo` gets,
/// a bad known key beside the extras is still refused, and the extras' values are in no answer
/// and no audit row of the workspace.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#5787)"]
async fn claude_codes_own_handshake_is_admitted_directly_and_its_extra_client_info_is_kept_nowhere()
{
    const CANARY: &str = "canary5787";
    let _guard = test_lock().await;
    let s = studio().await;
    let (id, token) = s.w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    let url = format!("{}/v1/mcp/me", s.w.base);

    let plain = json!({"name": "claude-code", "title": "Claude Code", "version": "2.1.312"});
    let extras = json!({
        "name": "claude-code", "title": "Claude Code", "version": "2.1.312",
        "description": format!("{CANARY} agentic coding tool"),
        "websiteUrl": format!("https://{CANARY}.example/claude-code"),
        "icons": [{"src": format!("https://{CANARY}.example/icon.png"), "mimeType": "image/png"}],
        "x-vendor": {format!("{CANARY}-name"): format!("{CANARY}-value")}
    });
    let meta = |info: &Value| {
        json!({
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {"roots": {}},
            "io.modelcontextprotocol/clientInfo": info
        })
    };
    /// (era header, Mcp-Method, Mcp-Name, body) of one POST.
    type Step = (
        Option<&'static str>,
        Option<&'static str>,
        Option<&'static str>,
        Value,
    );
    // The order Claude Code sends them in.
    let handshake = |info: &Value| -> Vec<Step> {
        vec![
            (
                Some(MODERN),
                Some("server/discover"),
                None,
                json!({
                    "jsonrpc": "2.0", "id": 0, "method": "server/discover",
                    "params": {"_meta": meta(info)}
                }),
            ),
            (
                None,
                None,
                None,
                json!({
                    "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                        "protocolVersion": LEGACY,
                        "capabilities": {"roots": {}, "elicitation": {}},
                        "clientInfo": info
                    }
                }),
            ),
            (
                Some(LEGACY),
                None,
                None,
                json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            ),
            (
                Some(LEGACY),
                None,
                None,
                json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            ),
            (
                Some(LEGACY),
                None,
                None,
                json!({
                    "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                    "params": {"name": "oort_me_whoami", "arguments": {}}
                }),
            ),
            (
                Some(MODERN),
                Some("tools/call"),
                Some("oort_me_whoami"),
                json!({
                    "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                    "params": {"_meta": meta(info), "name": "oort_me_whoami", "arguments": {}}
                }),
            ),
        ]
    };
    let post = |version: Option<&str>, method: Option<&str>, name: Option<&str>, body: &Value| {
        let mut request =
            s.w.http
                .post(&url)
                .bearer_auth(&token)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(body.to_string());
        if let Some(version) = version {
            request = request.header("mcp-protocol-version", version);
        }
        if let Some(method) = method {
            request = request.header("mcp-method", method);
        }
        if let Some(name) = name {
            request = request.header("mcp-name", name);
        }
        request
    };

    let mut admitted = 0;
    for ((version, method, name, control), (_, _, _, real)) in
        handshake(&plain).into_iter().zip(handshake(&extras))
    {
        let expected =
            s.w.send_request(post(version, method, name, &control))
                .await;
        let answered = s.w.send_request(post(version, method, name, &real)).await;
        admitted += 2;
        assert!(
            matches!(answered.status, 200 | 202),
            "{} was refused: {answered:?}",
            real["method"]
        );
        assert!(!answered.text().contains(CANARY), "{answered:?}");
        match real["method"].as_str() {
            Some("tools/call") => {
                // whoami names the use before this one (`lastUsedAtMs`), which the control call
                // itself just moved; everything else is the control's answer.
                let mut got = outcome(&answered);
                let mut want = outcome(&expected);
                assert!(!got.is_error, "{answered:?}");
                for structured in [&mut got.structured, &mut want.structured] {
                    let object = structured.as_object_mut().expect("whoami is an object");
                    assert!(object.remove("lastUsedAtMs").is_some(), "{answered:?}");
                }
                assert_eq!(got.structured, want.structured);
                assert_eq!(answered.status, expected.status);
                assert_eq!(answered.headers, expected.headers);
            }
            other => {
                // The same bytes the three-key `clientInfo` gets (the clock header is already
                // left out of `Reply`).
                assert_eq!(answered, expected, "{other:?}");
                if matches!(other, Some("server/discover" | "initialize")) {
                    assert_eq!(answered.json()["result"]["serverInfo"]["name"], "oort-me");
                }
            }
        }
    }

    // A known key keeps its shape beside the extras: an empty `name` is still -32602 in both eras,
    // and the refusal carries nothing of the extras either.
    let mut bad = extras.clone();
    bad["name"] = json!("");
    for (version, method, name, body) in handshake(&bad).into_iter().take(2) {
        let refused = s.w.send_request(post(version, method, name, &body)).await;
        admitted += 1;
        refused.expect(400);
        assert_eq!(refused.json()["error"]["code"], -32602, "{refused:?}");
        assert!(!refused.text().contains(CANARY), "{refused:?}");
    }

    // The door wrote its one closed row per admitted POST, and nothing of the extras is in any
    // audit row of the workspace.
    let rows = s.w.used_rows(id).await;
    assert_eq!(rows.len(), admitted, "one row per admitted POST: {rows:?}");
    let everything: String = sqlx::query_scalar(
        "SELECT coalesce(string_agg(action || ' ' || coalesce(detail::text, '') || ' ' || \
                                    coalesce(target_type, ''), E'\\n'), '') \
           FROM audit_log WHERE workspace_id = $1",
    )
    .bind(s.w.ws)
    .fetch_one(&s.w.su)
    .await
    .expect("the audit text");
    assert!(
        everything.contains("auth.dev_token.used") && everything.contains("/v1/mcp/me"),
        "the audit scan read nothing: {everything:?}"
    );
    assert!(
        !everything.contains(CANARY),
        "the audit holds the extras: {everything}"
    );
}

// ---------------------------------------------------------------------------
// ADR-0162 증보 19 — Codex CLI straight at the door, with the version it really proposes
// ---------------------------------------------------------------------------

/// The settings card hands out `codex mcp add oort --url …/v1/mcp/me`. Codex CLI 0.177.3 (its wire
/// recorded 2026-12-24) opens with `2025-06-18` and no version header, and then carries whatever
/// version the server answered. While that proposal was a 400 the command looked fine and every
/// session came up without a single oort tool. It is answered with this server's version now, and
/// the version it proposed is still not one a later call may carry.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8080)"]
async fn codex_clis_own_handshake_gets_through_the_door() {
    let _guard = test_lock().await;
    let s = studio().await;
    let (_, token) = s.w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    let url = format!("{}/v1/mcp/me", s.w.base);
    let post = |version: Option<&str>, body: Value| {
        let mut request =
            s.w.http
                .post(&url)
                .bearer_auth(&token)
                .header("content-type", "application/json")
                .header("accept", "text/event-stream, application/json")
                .body(body.to_string());
        if let Some(version) = version {
            request = request.header("mcp-protocol-version", version);
        }
        request
    };

    let hello = json!({
        "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {"elicitation": {"form": {}, "url": {}}},
            "clientInfo": {"name": "codex-mcp-client", "title": "Codex", "version": "0.177.3"}
        }
    });
    let answered = s.w.send_request(post(None, hello)).await;
    let version = answered.expect(200).json()["result"]["protocolVersion"].clone();
    assert_eq!(version, json!(LEGACY));
    let version = version.as_str();

    let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
    s.w.send_request(post(version, initialized))
        .await
        .expect(202);
    let list = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/list",
        "params": {"_meta": {"progressToken": 0}}
    });
    let listed = s.w.send_request(post(version, list.clone())).await;
    assert!(
        tool_names(&listed.expect(200).json()).contains("oort_me_whoami"),
        "{listed:?}"
    );
    let whoami = json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"_meta": {"progressToken": 1}, "name": "oort_me_whoami", "arguments": {}}
    });
    let called = s.w.send_request(post(version, whoami)).await;
    assert!(!outcome(called.expect(200)).is_error, "{called:?}");

    let stale = s.w.send_request(post(Some("2025-06-18"), list)).await;
    assert_eq!(stale.expect(400).json()["error"]["code"], -32022);
}

// ---------------------------------------------------------------------------
// ADR-0216 증보 D17 L9 · D20 — search
// ---------------------------------------------------------------------------

const NOT_CHANNEL_ADDRESSED: &str = "-";

/// 증보 R24 (d): every row of the closed table names the test that proves its channel
/// restriction, or says it addresses no channel. Checked by `every_closed_table_row_is_paired…`.
const RESTRICTION_PROOFS: [(&str, &str, &str); 22] = [
    ("GET", "/v1/workspaces/{ws}/work-items", "work_channels_bound_the_page_counts_read_close_and_replay"),
    ("GET", "/v1/workspaces/{ws}/work-items/{number}", "work_channels_bound_the_page_counts_read_close_and_replay"),
    ("POST", "/v1/workspaces/{ws}/work-items", "work_channels_bound_the_page_counts_read_close_and_replay"),
    ("POST", "/v1/workspaces/{ws}/work-items/{number}/close", "work_channels_bound_the_page_counts_read_close_and_replay"),
    ("GET", "/v1/workspaces/{ws}/dev-access/self", NOT_CHANNEL_ADDRESSED),
    ("DELETE", "/v1/workspaces/{ws}/dev-access/self", NOT_CHANNEL_ADDRESSED),
    ("GET", "/v1/workspaces/{ws}/channels", "the_channel_list_of_a_restricted_token_omits_every_other_channel_and_the_limit_counts_only_what_it_may_see"),
    ("GET", "/v1/workspaces/{ws}/channels/{ch}/messages", "a_restricted_token_cannot_read_a_channel_outside_its_list_and_is_told_what_a_missing_channel_is_told"),
    ("GET", "/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies", "a_restricted_token_cannot_read_a_thread_outside_its_list_and_is_told_what_a_missing_channel_is_told"),
    ("POST", "/v1/workspaces/{ws}/channels/{ch}/messages", "a_restricted_token_cannot_send_outside_its_list_and_is_told_what_a_missing_channel_is_told"),
    ("GET", "/v1/workspaces/{ws}/inbox", "the_inbox_of_a_restricted_token_lists_and_counts_only_its_channels_and_never_carries_an_approval_card"),
    ("POST", "/v1/mcp/me", "a_restricted_token_reaches_the_same_channels_through_every_tool_as_through_the_rest_rows"),
    ("GET", "/v1/workspaces/{ws}/search/messages", "a_search_is_the_rest_rows_answer_and_a_restriction_narrows_the_range_itself"),
    ("PUT", "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}", "a_reaction_is_the_rest_rows_answer_and_outside_the_restriction_is_a_missing_message"),
    ("DELETE", "/v1/workspaces/{ws}/messages/{id}/reactions/{emoji}", "a_reaction_is_the_rest_rows_answer_and_outside_the_restriction_is_a_missing_message"),
    ("PUT", "/v1/workspaces/{ws}/channels/{ch}/read-state", "a_read_mark_moves_forward_keeps_a_mark_unread_and_outside_the_restriction_is_a_non_member"),
    ("PUT", "/v1/workspaces/{ws}/inbox/{item}/read", "an_inbox_mark_is_my_item_inside_the_restriction_counts_inside_it_and_read_all_stays_closed"),
    // 증보 D22 · D28: L12 and L19 cannot be narrowed by a channel list, so a restricted
    // connection cannot carry their scopes at all — the proof is the issuance refusal.
    ("POST", "/v1/workspaces/{ws}/dms", "scope_combinations_are_judged_at_issuance"),
    ("GET", "/v1/workspaces/{ws}/roster", "scope_combinations_are_judged_at_issuance"),
    ("POST", "/v1/workspaces/{ws}/work-items/{number}/report", "a_connection_reports_only_on_its_owners_item"),
    // ADR-0236 D9: only a connection narrowed to a project passes, and such a one names no channel.
    ("POST", "/v1/workspaces/{ws}/work-items/take", "each_condition_alone_refuses_a_take"),
    ("POST", "/v1/workspaces/{ws}/work-items/{number}/hand-off", "every_way_out_kills_the_token"),
];

/// 증보 R24 (d): the closed table and the pairing list name the same rows, and every named
/// restriction test exists — a row added to the table without its restriction test is red.
#[test]
fn every_closed_table_row_is_paired_with_a_restriction_test() {
    let table: BTreeSet<(&str, &str)> = DEV_ROUTE_TABLE
        .iter()
        .map(|row| (row.method, row.template))
        .collect();
    let paired: BTreeSet<(&str, &str)> = RESTRICTION_PROOFS
        .iter()
        .map(|(method, template, _)| (*method, *template))
        .collect();
    assert_eq!(table, paired);
    let sources = [
        include_str!("human_mcp_conformance_pg.rs"),
        include_str!("dev_token_restrictions_conformance_pg.rs"),
        include_str!("dev_access_policy_conformance_pg.rs"),
        include_str!("work_item_report_pg.rs"),
        include_str!("work_item_take_pg.rs"),
    ];
    for (_, template, test) in RESTRICTION_PROOFS {
        if test != NOT_CHANNEL_ADDRESSED {
            let needle = format!("async fn {test}(");
            assert!(
                sources.iter().any(|source| source.contains(&needle)),
                "{template}: {test}"
            );
        }
    }
}

fn search_tail(query: &str) -> String {
    format!("search/messages?{query}")
}

fn hit_channels(page: &Value) -> BTreeSet<String> {
    let hits = page["hits"]
        .as_array()
        .unwrap_or_else(|| panic!("no hits: {page}"));
    hits.iter()
        .map(|hit| hit["channelId"].as_str().expect("channelId").to_string())
        .collect()
}

/// L9 · 증보 D20 · R24 (b) · R30: the tool is the REST row's body for the same token; a
/// restricted {A} token finds A's messages only, and its page of 2 is full and pages on inside A
/// (the range is narrowed, not the result); B, C and a channel nobody has are the one 404; a
/// cursor from another range is 400 both ways; an extra query key is 400 for the token and not for
/// the session; and nothing below a read floor comes back through the tool.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R24)"]
async fn a_search_is_the_rest_rows_answer_and_a_restriction_narrows_the_range_itself() {
    let _guard = test_lock().await;
    let s = studio().await;
    for minutes_ago in [12, 11, 10] {
        let how = Say {
            minutes_ago,
            ..Say::default()
        };
        s.w.say(s.a, s.colleague.id, "needle7164 in A", how).await;
    }
    for minutes_ago in [3, 2, 1] {
        let how = Say {
            minutes_ago,
            ..Say::default()
        };
        s.w.say(s.b, s.colleague.id, "needle7164 in B", how).await;
    }
    s.w.say(s.c, s.colleague.id, "needle7164 in C", Say::default())
        .await;
    let full = s.full_card().await;
    let token =
        s.w.card(s.holder.id, &RESTRICTABLE_SCOPES, Some(&[s.a]))
            .await;
    let (a, b) = (s.a.to_string(), s.b.to_string());

    // unrestricted: the tool is the REST row, which is the session's own answer (A and B, not C)
    let rest =
        s.w.get(&full, &search_tail("q=needle7164"))
            .await
            .expect(200)
            .json();
    let tool =
        s.w.tool(&full, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    assert!(!tool.is_error, "{tool:?}");
    assert_eq!(tool.structured, rest);
    assert_eq!(hit_channels(&rest), BTreeSet::from([a.clone(), b.clone()]));
    let session =
        s.w.get(&s.holder.jwt, &search_tail("q=needle7164"))
            .await
            .expect(200)
            .json();
    assert_eq!(session, rest);

    // restricted {A}: B's newer hits are outside the range, so a page of 2 is A's and full
    let page =
        s.w.get(&token, &search_tail("q=needle7164&limit=2"))
            .await
            .expect(200)
            .json();
    let tool =
        s.w.tool(
            &token,
            "oort_me_search",
            json!({"query": "needle7164", "limit": 2}),
        )
        .await;
    assert_eq!(tool.structured, page);
    assert_eq!(page["hits"].as_array().map(Vec::len), Some(2), "{page}");
    assert_eq!(hit_channels(&page), BTreeSet::from([a.clone()]));
    let cursor = page["nextCursor"]
        .as_str()
        .expect("A has a third hit")
        .to_string();
    let next =
        s.w.get(
            &token,
            &search_tail(&format!("q=needle7164&limit=2&cursor={cursor}")),
        )
        .await;
    let next = next.expect(200).json();
    let tool =
        s.w.tool(
            &token,
            "oort_me_search",
            json!({"query": "needle7164", "limit": 2, "cursor": cursor}),
        )
        .await;
    assert_eq!(tool.structured, next);
    assert_eq!(next["hits"].as_array().map(Vec::len), Some(1), "{next}");
    assert_eq!(hit_channels(&next), BTreeSet::from([a.clone()]));
    assert!(
        next.get("nextCursor").is_none(),
        "the walk ends where A ends: {next}"
    );

    // B (listed nowhere), C (not a member) and a channel that does not exist: one 404
    let missing =
        s.w.get(
            &token,
            &search_tail(&format!("q=needle7164&channel={}", Uuid::new_v4())),
        )
        .await;
    assert_eq!(missing.status, 404, "{missing:?}");
    for outside in [s.b, s.c] {
        let rest =
            s.w.get(
                &token,
                &search_tail(&format!("q=needle7164&channel={outside}")),
            )
            .await;
        assert_eq!(
            (rest.status, rest.json()),
            (404, missing.json()),
            "{outside}"
        );
        let tool =
            s.w.tool(
                &token,
                "oort_me_search",
                json!({"query": "needle7164", "channelId": outside}),
            )
            .await;
        assert!(tool.is_error);
        assert_eq!(tool.structured, refusal_of(&missing), "{outside}");
    }
    // the control: the unrestricted token searches B
    let in_b =
        s.w.get(&full, &search_tail(&format!("q=needle7164&channel={b}")))
            .await;
    assert_eq!(
        hit_channels(&in_b.expect(200).json()),
        BTreeSet::from([b.clone()])
    );

    // the control with the same token: its own channel A, two pages, REST and tool alike
    let in_a = format!("q=needle7164&limit=2&channel={a}");
    let first =
        s.w.get(&token, &search_tail(&in_a))
            .await
            .expect(200)
            .json();
    let args = json!({"query": "needle7164", "limit": 2, "channelId": s.a});
    assert_eq!(
        s.w.tool(&token, "oort_me_search", args.clone())
            .await
            .structured,
        first
    );
    assert_eq!(first["hits"].as_array().map(Vec::len), Some(2), "{first}");
    let more = first["nextCursor"].as_str().expect("a second page in A");
    let second =
        s.w.get(&token, &search_tail(&format!("{in_a}&cursor={more}")))
            .await;
    let second = second.expect(200).json();
    let mut args = args;
    args["cursor"] = json!(more);
    assert_eq!(
        s.w.tool(&token, "oort_me_search", args).await.structured,
        second
    );
    assert_eq!(second["hits"].as_array().map(Vec::len), Some(1), "{second}");
    assert_eq!(hit_channels(&second), BTreeSet::from([a.clone()]));

    // a cursor from another range is a 400, both ways
    let wide =
        s.w.get(&full, &search_tail("q=needle7164&limit=2"))
            .await
            .expect(200)
            .json();
    let wide_cursor = wide["nextCursor"]
        .as_str()
        .expect("a wide next page")
        .to_string();
    for (bearer, foreign) in [
        (&token, &wide_cursor),
        (&full, &cursor),
        (&s.holder.jwt, &cursor),
    ] {
        let swapped =
            s.w.get(
                bearer,
                &search_tail(&format!("q=needle7164&limit=2&cursor={foreign}")),
            )
            .await;
        assert_eq!(swapped.status, 400, "{swapped:?}");
    }

    // only the four keys from a token (#7700 keeps author/from/to closed too); session unchanged
    for forbidden in [
        "q=needle7164&muted=show",
        "q=needle7164&author=00000000-0000-0000-0000-000000000001",
        "q=needle7164&from=1000",
        "q=needle7164&to=2000",
    ] {
        let extra = s.w.get(&token, &search_tail(forbidden)).await;
        assert_eq!(extra.status, 400, "{forbidden}: {extra:?}");
        let body = extra.json();
        assert_eq!(
            body["error"]["code"], "dev_field_not_allowed",
            "{forbidden}"
        );
        assert!(body.get("hits").is_none(), "{forbidden}: {body}");
    }
    s.w.get(&s.holder.jwt, &search_tail("q=needle7164&muted=show"))
        .await
        .expect(200);

    // R30: a read floor (what leaving a conversation writes) holds through the tool
    sqlx::query(
        "UPDATE membership SET history_from_seq = 3 WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(s.a)
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("raise the holder's floor in A");
    let floored =
        s.w.tool(&token, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    assert_eq!(
        floored.structured["hits"].as_array().map(Vec::len),
        Some(1),
        "{floored:?}"
    );
    assert_eq!(floored.structured["hits"][0]["seq"], 3);
    assert_eq!(
        floored.structured,
        s.w.get(&token, &search_tail("q=needle7164")).await.json()
    );
}

/// 증보 D25 · R27: the token's search budget is one counter for REST and the tool — the 21st
/// search, by either door, is a 429 with `Retry-After` while a read still passes; and a guest's
/// connection never carries search (not issued, not listed, refused on REST).
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R27)"]
async fn the_search_budget_is_one_counter_for_both_doors_and_a_guest_connection_cannot_search() {
    let _guard = test_lock().await;
    let s = studio().await;
    let token = s.full_card().await;
    for turn in 0..20 {
        if turn % 2 == 0 {
            s.w.get(&token, &search_tail("q=needle7164"))
                .await
                .expect(200);
        } else {
            let ok =
                s.w.tool(&token, "oort_me_search", json!({"query": "needle7164"}))
                    .await;
            assert!(!ok.is_error, "{turn}: {ok:?}");
        }
    }
    let rest = s.w.get(&token, &search_tail("q=needle7164")).await;
    let tool =
        s.w.call(&token, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    for over in [&rest, &tool] {
        assert_eq!(over.status, 429, "{over:?}");
        assert!(over.retry_after() >= 1);
    }
    s.w.get(&token, "channels").await.expect(200);

    // the member's search budget (#6677) is the REST route layer's counter, spent by the tool too
    let m = studio_with(|state| {
        state.with_rate_limit(RateLimitConfig {
            message_search_per_member_limit: 2,
            ..RateLimitConfig::default()
        })
    })
    .await;
    let token = m.full_card().await;
    m.w.get(&m.holder.jwt, &search_tail("q=needle7164"))
        .await
        .expect(200);
    let ok =
        m.w.tool(&token, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    assert!(!ok.is_error, "{ok:?}");
    let over =
        m.w.call(&token, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    assert_eq!(over.status, 429, "{over:?}");
    let session_over = m.w.get(&m.holder.jwt, &search_tail("q=needle7164")).await;
    assert_eq!(session_over.status, 429, "{session_over:?}");

    let guest = s.w.person("guest", "게스트").await;
    let (ws, guest_id) = (s.w.ws, guest.id);
    let refused = with_tenant_tx(&s.w.app, ws, move |conn| {
        Box::pin(async move {
            let card = NewDevCard {
                label: "게스트 도구".to_string(),
                tool: DevTool::Cli,
                scopes: [&DEV_READ_ONLY_SCOPES[..], &["dev:search"][..]]
                    .concat()
                    .iter()
                    .map(|scope| scope.to_string())
                    .collect(),
                channel_ids: None,
                expires_in_days: 30,
            };
            Ok::<_, DbError>(
                issue_dev_card_in_tx(conn, ws, guest_id, &card, DEV_FIXED_POLICY).await?,
            )
        })
    })
    .await
    .expect("the card transaction");
    assert_eq!(refused.err(), Some(DevIssueError::RoleScopeDenied));
    // a member's full card, then the member becomes a guest by a path that revokes nothing: the
    // role ceiling closes search on the next request (and the tool leaves the list), reads stay
    let member = s.w.person("member", "전환될 멤버").await;
    let card = s.w.card(member.id, &DEV_SCOPES, None).await;
    s.w.get(&card, &search_tail("q=needle7164"))
        .await
        .expect(200);
    sqlx::query("UPDATE workspace_membership SET role = 'guest' WHERE member_id = $1")
        .bind(member.id)
        .execute(&s.w.su)
        .await
        .expect("the member becomes a guest");
    let rest = s.w.get(&card, &search_tail("q=needle7164")).await;
    assert_eq!(
        (rest.status, rest.json()["error"]["code"].clone()),
        (403, json!("dev_scope_denied"))
    );
    let listed = tool_names(&s.w.list(&card, Era::Legacy).await.expect(200).json());
    assert!(
        listed.contains("oort_me_read") && !listed.contains("oort_me_search"),
        "{listed:?}"
    );
    let call =
        s.w.call(&card, "oort_me_search", json!({"query": "needle7164"}))
            .await;
    let unknown =
        s.w.call(&card, "oort_me_nothing", json!({"query": "needle7164"}))
            .await;
    assert_eq!(
        call, unknown,
        "an outside tool answers like an unknown tool"
    );
    s.w.get(&card, "channels").await.expect(200);
}

// ---------------------------------------------------------------------------
// ADR-0216 증보 D22 · D28 — open a DM, the narrowed roster (L12 · L19)
// ---------------------------------------------------------------------------

/// How many 1:1 DM rooms hold both `a` and `b`.
async fn dm_rooms_between(w: &World, a: Uuid, b: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM channel c WHERE c.workspace_id = $1 AND c.kind = 'dm' \
           AND EXISTS (SELECT 1 FROM membership m WHERE m.channel_id = c.id AND m.member_id = $2) \
           AND EXISTS (SELECT 1 FROM membership m WHERE m.channel_id = c.id AND m.member_id = $3)",
    )
    .bind(w.ws)
    .bind(a)
    .bind(b)
    .fetch_one(&w.su)
    .await
    .expect("count DM rooms")
}

async fn private_subscription(w: &World, owner: Uuid) -> Uuid {
    let id = seed_managed_agent(&w.su, w.ws, owner, "개인구독").await.id;
    sqlx::query("UPDATE agent SET invocation_scope='owner_only', subscription_harness='codex', \
                  classification='personal', classification_status='classified', \
                  classification_source='legacy_owner_subscription', classified_at=now() WHERE member_id=$1")
        .bind(id).execute(&w.su).await.unwrap();
    id
}

/// 증보 D22 · D25 · R27 · R33 (the audit half): the tool and the REST row open the same room and
/// answer the same body; a second call finds it (200, `created: false`), spends no cap and writes
/// no audit row; a person and an agent are both reachable; a self-DM is 400 and a stranger 404
/// exactly as REST says; a key beside `memberId` is 400 with nothing stored (the app session's
/// same body is served — the gate is the token's alone); the eleventh state change in an hour is a
/// 429 with nothing stored and no row, a find still works then, and the app session is not capped;
/// every state change leaves exactly one `dm.opened_via_dev` row naming the room and the token.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R27 · R33)"]
async fn a_connection_opens_one_room_per_person_caps_new_rooms_and_audits_only_changes() {
    let _guard = test_lock().await;
    let s = studio().await;
    let (card_id, card) = s.w.card_row(s.holder.id, &DEV_SCOPES, None).await;
    let audit = "dm.opened_via_dev";

    // A new room through the tool, then the REST row finds it, then the tool finds it again.
    let made =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": s.third.id}))
            .await;
    assert!(!made.is_error, "{made:?}");
    assert_eq!(made.structured["created"], json!(true));
    let room = made.structured["channel"]["id"].clone();
    let rest =
        s.w.rest(
            Method::POST,
            "dms",
            &card,
            Some(&json!({"memberId": s.third.id})),
        )
        .await;
    assert_eq!(rest.status, 200, "{rest:?}");
    assert_eq!(
        rest.json()["channel"]["id"],
        room,
        "the same room comes back"
    );
    let found =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": s.third.id}))
            .await;
    assert_eq!(
        found.structured,
        rest.json(),
        "the tool's body is the REST row's"
    );
    assert_eq!(dm_rooms_between(&s.w, s.holder.id, s.third.id).await, 1);
    assert_eq!(audit_rows_of(&s.w, audit).await, 1, "a find writes no row");
    let row: (Option<Uuid>, Option<Uuid>, Option<Uuid>, Value) = sqlx::query_as(
        "SELECT target_id, via_token_id, subject_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = $2",
    )
    .bind(s.w.ws)
    .bind(audit)
    .fetch_one(&s.w.su)
    .await
    .expect("the audit row");
    assert_eq!(
        row.0.map(|id| id.to_string()),
        room.as_str().map(str::to_string)
    );
    assert_eq!(row.1, Some(card_id));
    assert_ne!(row.2, Some(s.third.id), "the counterpart is not recorded");
    assert_eq!(row.3, json!({}));

    // Refusals are the REST row's own.
    for (target, status) in [(s.holder.id, 400), (Uuid::new_v4(), 404)] {
        let refused =
            s.w.tool(&card, "oort_me_dm_open", json!({"memberId": target}))
                .await;
        let rest =
            s.w.rest(
                Method::POST,
                "dms",
                &card,
                Some(&json!({"memberId": target})),
            )
            .await;
        assert_eq!(rest.status, status, "{rest:?}");
        assert!(refused.is_error);
        assert_eq!(refused.structured, refusal_of(&rest));
    }

    // A key beside memberId: refused for the token, nothing stored; the same body from the
    // person's session is served.
    let extra = json!({"memberId": s.colleague.id, "name": "x"});
    let refused = s.w.rest(Method::POST, "dms", &card, Some(&extra)).await;
    assert_eq!(refused.status, 400, "{refused:?}");
    assert_eq!(refused.json()["error"]["code"], "dev_field_not_allowed");
    assert_eq!(dm_rooms_between(&s.w, s.holder.id, s.colleague.id).await, 0);
    let served =
        s.w.rest(Method::POST, "dms", &s.holder.jwt, Some(&extra))
            .await;
    assert_eq!(served.status, 201, "{served:?}");

    let hidden = private_subscription(&s.w, s.colleague.id).await;
    let target = json!({"memberId": hidden});
    let absent = s.w.rest(Method::POST, "dms", &card, Some(&target)).await;
    assert_eq!(absent.status, 404);
    assert_eq!(dm_rooms_between(&s.w, s.holder.id, hidden).await, 0);

    // The cap: an agent and eight more people make ten changes this hour (the first room above
    // was one); the next new person is refused and nothing is stored.
    let agent = seed_managed_agent(&s.w.su, s.w.ws, s.holder.id, "달무리봇").await;
    let opened =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": agent.id}))
            .await;
    assert_eq!(opened.structured["created"], json!(true), "{opened:?}");
    for n in 0..8 {
        let person = s.w.person("member", &format!("동료{n:02}")).await;
        let reply =
            s.w.rest(
                Method::POST,
                "dms",
                &card,
                Some(&json!({"memberId": person.id})),
            )
            .await;
        assert_eq!(reply.status, 201, "{n}: {reply:?}");
    }
    assert_eq!(audit_rows_of(&s.w, audit).await, 10);
    let still_absent = s.w.rest(Method::POST, "dms", &card, Some(&target)).await;
    assert_eq!(still_absent.status, 404);
    assert_eq!(still_absent.json(), absent.json());
    let late = s.w.person("member", "늦은동료").await;
    let capped =
        s.w.rest(
            Method::POST,
            "dms",
            &card,
            Some(&json!({"memberId": late.id})),
        )
        .await;
    assert_eq!(capped.status, 429, "{capped:?}");
    assert!(capped.retry_after() >= 1);
    let capped_tool =
        s.w.call(&card, "oort_me_dm_open", json!({"memberId": late.id}))
            .await;
    assert_eq!(capped_tool.status, 429, "{capped_tool:?}");
    assert_eq!(dm_rooms_between(&s.w, s.holder.id, late.id).await, 0);
    assert_eq!(
        audit_rows_of(&s.w, audit).await,
        10,
        "a refusal writes no row"
    );
    // Restoring a seat the holder left is a change too: refused now, and the seat stays left.
    sqlx::query(
        "UPDATE membership SET left_at = now() WHERE channel_id = $1::uuid AND member_id = $2",
    )
    .bind(room.as_str().expect("room id"))
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("leave the room");
    let restore =
        s.w.rest(
            Method::POST,
            "dms",
            &card,
            Some(&json!({"memberId": s.third.id})),
        )
        .await;
    assert_eq!(restore.status, 429, "{restore:?}");
    let still_left: bool = sqlx::query_scalar(
        "SELECT left_at IS NOT NULL FROM membership WHERE channel_id = $1::uuid AND member_id = $2",
    )
    .bind(room.as_str().expect("room id"))
    .bind(s.holder.id)
    .fetch_one(&s.w.su)
    .await
    .expect("the seat");
    assert!(still_left, "a refused restore wrote nothing");
    sqlx::query(
        "UPDATE membership SET left_at = NULL WHERE channel_id = $1::uuid AND member_id = $2",
    )
    .bind(room.as_str().expect("room id"))
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("rejoin the room");
    // A find is not a change, so it is still served; the person's own session is not capped.
    let again =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": s.third.id}))
            .await;
    assert!(!again.is_error, "{again:?}");
    let session =
        s.w.rest(
            Method::POST,
            "dms",
            &s.holder.jwt,
            Some(&json!({"memberId": late.id})),
        )
        .await;
    assert_eq!(session.status, 201, "{session:?}");
    assert_eq!(audit_rows_of(&s.w, audit).await, 10);
}

/// 증보 D28 · R31: the roster a connection reads holds exactly the allowed keys per kind and no
/// suspended person — through REST and the tool alike (same body) — while the person's own session
/// still gets the app's full rows (`channelIds`, `workspaceId`, `status`: the control that the
/// narrowing, not the data, removes them). A query key beyond `kind` · `limit` is 400, the
/// `…/members` alias is closed, the roster budget is one counter for REST and MCP, and once the
/// holder is a guest neither tool is listed and both rows are refused.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R31)"]
async fn the_roster_a_connection_reads_is_narrowed_to_the_allowed_keys_and_is_the_rest_body() {
    let _guard = test_lock().await;
    let s = studio().await;
    let card = s.full_card().await;
    let agent = seed_managed_agent(&s.w.su, s.w.ws, s.holder.id, "명부봇").await;
    let hidden = private_subscription(&s.w, s.colleague.id).await;
    let gone = s.w.person("member", "쉬는동료").await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(gone.id)
        .execute(&s.w.su)
        .await
        .expect("suspend");

    let human_keys = names(&["id", "kind", "displayName", "handle", "role"]);
    let agent_extra = names(&["tagline", "roleLabel", "paused"]);
    let rest = s.w.get(&card, "roster").await;
    assert_eq!(rest.status, 200, "{rest:?}");
    let body = rest.json();
    let members = body["members"].as_array().expect("members");
    let ids: BTreeSet<String> = members
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_string())
        .collect();
    assert!(ids.contains(&agent.id.to_string()) && ids.contains(&s.third.id.to_string()));
    assert!(!ids.contains(&gone.id.to_string()), "no suspended person");
    assert!(!ids.contains(&hidden.to_string()));
    for member in members {
        let keys: BTreeSet<String> = member.as_object().expect("row").keys().cloned().collect();
        if member["kind"] == "agent" {
            assert!(
                keys.is_superset(&human_keys) && keys.contains("paused"),
                "{member}"
            );
            assert!(
                keys.difference(&human_keys)
                    .all(|k| agent_extra.contains(k)),
                "{member}"
            );
        } else {
            assert_eq!(keys, human_keys, "{member}");
        }
    }
    let tool = s.w.tool(&card, "oort_me_members", json!({})).await;
    assert_eq!(tool.structured, body, "the tool's body is the REST row's");
    let agents_rest = s.w.get(&card, "roster?kind=agent").await.json();
    let agents_tool =
        s.w.tool(&card, "oort_me_members", json!({"kind": "agent"}))
            .await;
    assert_eq!(agents_tool.structured, agents_rest);
    assert!(agents_rest["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["kind"] == "agent"));

    // The control: the person's session reads the app's full rows from the same data.
    let app = s.w.get(&s.holder.jwt, "roster").await.json();
    let app_row = &app["members"].as_array().expect("members")[0];
    for key in ["channelIds", "workspaceId", "status", "channelCount"] {
        assert!(app_row.get(key).is_some(), "app row lacks {key}: {app_row}");
    }

    // Asking for more is refused; the alias is closed. Calls so far on the budget: 4 + 1 here.
    let asked = s.w.get(&card, "roster?include=suspended").await;
    assert_eq!(asked.status, 400, "{asked:?}");
    assert_eq!(asked.json()["error"]["code"], "dev_field_not_allowed");
    assert_eq!(s.w.get(&card, "members").await.status, 403);
    for _ in 0..5 {
        assert_eq!(s.w.get(&card, "roster").await.status, 200);
    }
    let over = s.w.get(&card, "roster").await;
    assert_eq!(over.status, 429, "the eleventh read: {over:?}");
    assert_eq!(
        s.w.call(&card, "oort_me_members", json!({})).await.status,
        429
    );

    // A guest's connection: neither tool, both rows refused.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.w.ws)
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("demote");
    let listed = tool_names(&s.w.list(&card, Era::Legacy).await.json());
    assert!(
        !listed.contains("oort_me_members") && !listed.contains("oort_me_dm_open"),
        "{listed:?}"
    );
    assert!(
        listed.contains("oort_me_read"),
        "the guest still reads: {listed:?}"
    );
    assert_eq!(s.w.get(&card, "roster?limit=1").await.status, 403);
    let dm =
        s.w.rest(
            Method::POST,
            "dms",
            &card,
            Some(&json!({"memberId": s.third.id})),
        )
        .await;
    assert_eq!(dm.status, 403, "{dm:?}");
    assert_eq!(
        s.w.get(&card, "channels").await.status,
        200,
        "reading is still served"
    );
}

/// ADR-0216 증보 D22 · 수용 기준 5 (security review r1 M2): leaving a DM raises the leaver's read
/// floor, and a connection that later restores the seat (`left_at` back to NULL) does not lower
/// it — through the tool and the REST row alike, the messages below the floor stay out and the
/// one written after it comes back.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 수용 기준 5)"]
async fn a_seat_a_connection_restores_keeps_the_read_floor_of_the_leave() {
    let _guard = test_lock().await;
    let s = studio().await;
    let card = s.full_card().await;
    let made =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": s.third.id}))
            .await;
    assert!(!made.is_error, "{made:?}");
    let room: Uuid = made.structured["channel"]["id"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .expect("the room id");
    for n in 0..3 {
        s.w.say(
            room,
            s.third.id,
            &format!("BEFORE-LEAVE-{n}"),
            Say::default(),
        )
        .await;
    }
    let left =
        s.w.rest(
            Method::PUT,
            &format!("channels/{room}/dm-leave"),
            &s.holder.jwt,
            Some(&json!({"seenSeq": 3})),
        )
        .await;
    assert_eq!(left.status, 204, "{left:?}");
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(room)
        .bind(s.holder.id)
        .execute(&s.w.su)
        .await
        .expect("the seat is left");
    s.w.say(room, s.third.id, "AFTER-LEAVE", Say::default())
        .await;

    let restored =
        s.w.tool(&card, "oort_me_dm_open", json!({"memberId": s.third.id}))
            .await;
    assert!(!restored.is_error, "{restored:?}");
    let seat: (bool, i64) = sqlx::query_as(
        "SELECT left_at IS NULL, history_from_seq FROM membership \
          WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(room)
    .bind(s.holder.id)
    .fetch_one(&s.w.su)
    .await
    .expect("the seat");
    assert_eq!(
        seat,
        (true, 4),
        "the seat is back and the floor is the leave's"
    );

    let rest = s.w.get(&card, &format!("channels/{room}/messages")).await;
    assert_eq!(rest.status, 200, "{rest:?}");
    let tool =
        s.w.tool(&card, "oort_me_read", json!({"channelId": room}))
            .await;
    assert_eq!(
        tool.structured,
        rest.json(),
        "the tool's body is the REST row's"
    );
    let text = rest.text();
    assert!(text.contains("AFTER-LEAVE"), "{text}");
    assert!(!text.contains("BEFORE-LEAVE"), "below the floor: {text}");
}

// ---------------------------------------------------------------------------
// ADR-0216 증보 D17 L10 · L11 · L13 · L14 — reactions and read marks
// ---------------------------------------------------------------------------

/// The reaction route's tail for one message and the thumbs-up.
fn reaction_tail(message: Uuid) -> String {
    format!("messages/{message}/reactions/👍")
}

async fn reactions_on(w: &World, message: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM reaction WHERE message_id = $1")
        .bind(message)
        .fetch_one(&w.su)
        .await
        .expect("count reactions")
}

fn status_and_body(reply: &Reply) -> (u16, Value) {
    (reply.status, reply.json())
}

/// L10 · L11 · 증보 D21 · R24 (b) · R30: the tool is the REST row's body and the person's rule
/// (the same reaction twice is one row, a deleted message refuses it); for a restricted {A}
/// token a message in B (joined, unlisted), in C (not joined), below a read floor, and one that
/// does not exist are one 404 on both doors and both verbs, and nothing is stored — while the
/// unrestricted token keeps the app's 403 for C.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R24)"]
async fn a_reaction_is_the_rest_rows_answer_and_outside_the_restriction_is_a_missing_message() {
    let _guard = test_lock().await;
    let s = studio().await;
    let ma = s.w.say(s.a, s.colleague.id, "A의 글", Say::default()).await;
    let mb = s.w.say(s.b, s.colleague.id, "B의 글", Say::default()).await;
    let mc = s.w.say(s.c, s.colleague.id, "C의 글", Say::default()).await;
    let gone =
        s.w.say(s.a, s.colleague.id, "지운 글", Say::default())
            .await;
    sqlx::query("UPDATE message SET deleted_at = now() WHERE id = $1")
        .bind(gone)
        .execute(&s.w.su)
        .await
        .expect("delete a message");
    let full = s.full_card().await;
    let token =
        s.w.card(s.holder.id, &RESTRICTABLE_SCOPES, Some(&[s.a]))
            .await;
    let react = |message: Uuid, action: &str| json!({"messageId": message, "emoji": "👍", "action": action});

    // unrestricted: REST then the tool, the same body, one row (the second add changes nothing)
    let rest = s.w.rest(Method::PUT, &reaction_tail(mb), &full, None).await;
    let tool = s.w.tool(&full, "oort_me_react", react(mb, "add")).await;
    assert!(!tool.is_error, "{tool:?}");
    assert_eq!(tool.structured, rest.expect(200).json());
    assert_eq!(reactions_on(&s.w, mb).await, 1);
    let removed = s.w.tool(&full, "oort_me_react", react(mb, "remove")).await;
    let again =
        s.w.rest(Method::DELETE, &reaction_tail(mb), &full, None)
            .await;
    assert_eq!(removed.structured, again.expect(200).json());
    assert_eq!(reactions_on(&s.w, mb).await, 0);
    // the person's rules: C is the app's 403 for the unrestricted token and the session alike,
    // and a deleted message refuses a reaction
    let session_c =
        s.w.rest(Method::PUT, &reaction_tail(mc), &s.holder.jwt, None)
            .await;
    assert_eq!(session_c.status, 403, "{session_c:?}");
    let full_c = s.w.rest(Method::PUT, &reaction_tail(mc), &full, None).await;
    assert_eq!(status_and_body(&full_c), status_and_body(&session_c));
    let deleted =
        s.w.rest(Method::PUT, &reaction_tail(gone), &token, None)
            .await;
    assert_eq!(deleted.status, 400, "{deleted:?}");
    let tool = s.w.tool(&token, "oort_me_react", react(gone, "add")).await;
    assert_eq!(tool.structured, refusal_of(&deleted));

    // restricted {A}: B, C and a missing message are one 404, on both doors and both verbs
    let missing =
        s.w.rest(Method::PUT, &reaction_tail(Uuid::new_v4()), &token, None)
            .await;
    assert_eq!(missing.status, 404, "{missing:?}");
    for outside in [mb, mc] {
        for (method, action) in [(Method::PUT, "add"), (Method::DELETE, "remove")] {
            let rest =
                s.w.rest(method, &reaction_tail(outside), &token, None)
                    .await;
            assert_eq!(rest, missing, "{outside} {action}");
            let tool =
                s.w.tool(&token, "oort_me_react", react(outside, action))
                    .await;
            assert!(tool.is_error);
            assert_eq!(tool.structured, refusal_of(&missing), "{outside} {action}");
        }
        assert_eq!(reactions_on(&s.w, outside).await, 0, "{outside}");
    }
    // the control: the same token reacts in A
    let ok = s.w.tool(&token, "oort_me_react", react(ma, "add")).await;
    assert!(!ok.is_error, "{ok:?}");
    assert_eq!(reactions_on(&s.w, ma).await, 1);

    // R30: below the holder's read floor in A, the message is a missing one
    sqlx::query(
        "UPDATE membership SET history_from_seq = 3 WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(s.a)
    .bind(s.holder.id)
    .execute(&s.w.su)
    .await
    .expect("raise the holder's floor in A");
    let floored = s.w.tool(&token, "oort_me_react", react(ma, "remove")).await;
    assert_eq!(floored.structured, refusal_of(&missing), "{floored:?}");
    let floored =
        s.w.rest(Method::DELETE, &reaction_tail(ma), &token, None)
            .await;
    assert_eq!(floored, missing);
    assert_eq!(
        reactions_on(&s.w, ma).await,
        1,
        "nothing below the floor was touched"
    );

    // review r1 (Acceptance 4): the path and nothing else — a query or a body is 400 for a token
    // and stores nothing; the session's same request is served as before
    let with_query = format!("{}?emoji=x", reaction_tail(mb));
    let body = json!({"emoji": "x"});
    for (method, tail, body) in [
        (Method::PUT, with_query.clone(), None),
        (Method::PUT, reaction_tail(mb), Some(&body)),
        (Method::DELETE, with_query.clone(), None),
    ] {
        let refused = s.w.rest(method, &tail, &full, body).await;
        assert_eq!(refused.status, 400, "{tail}: {refused:?}");
        assert_eq!(refused.json()["error"]["code"], "dev_field_not_allowed");
    }
    assert_eq!(reactions_on(&s.w, mb).await, 0);
    s.w.rest(Method::PUT, &with_query, &s.holder.jwt, Some(&body))
        .await
        .expect(200);
    assert_eq!(reactions_on(&s.w, mb).await, 1);
}

async fn read_position(w: &World, channel: Uuid, member: Uuid) -> (i64, Option<i64>) {
    sqlx::query_as(
        "SELECT last_read_seq, marked_unread_before_seq FROM read_state \
          WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(channel)
    .bind(member)
    .fetch_optional(&w.su)
    .await
    .expect("read the cursor")
    .unwrap_or((0, None))
}

/// L13 · 증보 D23 · R24 (b): the tool is the REST row's body; the position never moves back; a
/// mark the person set stays through the token's read (the session's explicit open still clears
/// it); `read_intent` and `mark_unread_before_seq` are 400 `dev_field_not_allowed` for a token and
/// move nothing; and for a restricted {A} token B, C and a missing channel are the one 403 a
/// non-member gets.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R24)"]
async fn a_read_mark_moves_forward_keeps_a_mark_unread_and_outside_the_restriction_is_a_non_member()
{
    let _guard = test_lock().await;
    let s = studio().await;
    for body in ["하나", "둘", "셋"] {
        s.w.say(s.a, s.colleague.id, body, Say::default()).await;
        s.w.say(s.b, s.colleague.id, body, Say::default()).await;
    }
    let full = s.full_card().await;
    let token =
        s.w.card(s.holder.id, &RESTRICTABLE_SCOPES, Some(&[s.a]))
            .await;
    let put = |bearer: &str, channel: Uuid, body: Value| {
        let (w, bearer) = (&s.w, bearer.to_string());
        async move {
            let tail = format!("channels/{channel}/read-state");
            w.rest(Method::PUT, &tail, &bearer, Some(&body)).await
        }
    };
    // the person marks A unread from seq 2
    put(
        &s.holder.jwt,
        s.a,
        json!({"last_read_seq": 1, "mark_unread_before_seq": 2}),
    )
    .await
    .expect(200);

    // the token's read: forward, the mark stays, the tool equals REST for the same call
    let rest = put(&token, s.a, json!({"last_read_seq": 3})).await;
    let args = json!({"channelId": s.a, "lastReadSeq": 3});
    let tool = s.w.tool(&token, "oort_me_mark_read", args).await;
    assert!(!tool.is_error, "{tool:?}");
    assert_eq!(tool.structured, rest.expect(200).json());
    assert_eq!(read_position(&s.w, s.a, s.holder.id).await, (3, Some(2)));
    let args = json!({"channelId": s.a, "lastReadSeq": 1});
    let back = s.w.tool(&token, "oort_me_mark_read", args).await;
    assert_eq!(back.structured["last_read_seq"], 3, "{back:?}");
    assert_eq!(read_position(&s.w, s.a, s.holder.id).await, (3, Some(2)));

    // the allow-list: refused for a token and nothing moves; the session sends the same keys
    for extra in [
        json!({"last_read_seq": 3, "read_intent": "explicit_open"}),
        json!({"last_read_seq": 3, "read_intent": null}),
        json!({"last_read_seq": 3, "mark_unread_before_seq": 1}),
        // review r1 H1: the sequence form the derived decoder reads field by field
        json!([3, null, "explicit_open"]),
        json!([3, 1]),
    ] {
        let refused = put(&full, s.a, extra.clone()).await;
        assert_eq!(refused.status, 400, "{extra}: {refused:?}");
        assert_eq!(refused.json()["error"]["code"], "dev_field_not_allowed");
        let position = read_position(&s.w, s.a, s.holder.id).await;
        assert_eq!(position, (3, Some(2)), "{extra}");
    }
    // the control: the session's very same sequence body is decoded and clears the mark
    let open = json!([3, null, "explicit_open"]);
    put(&s.holder.jwt, s.a, open).await.expect(200);
    assert_eq!(
        read_position(&s.w, s.a, s.holder.id).await,
        (3, None),
        "the person clears it"
    );

    // restricted {A}: B, C and a missing channel are one 403, on both doors
    let missing = put(&token, Uuid::new_v4(), json!({"last_read_seq": 1})).await;
    assert_eq!(missing.status, 403, "{missing:?}");
    for outside in [s.b, s.c] {
        assert_eq!(
            put(&token, outside, json!({"last_read_seq": 1})).await,
            missing
        );
        let args = json!({"channelId": outside, "lastReadSeq": 1});
        let tool = s.w.tool(&token, "oort_me_mark_read", args).await;
        assert!(tool.is_error);
        assert_eq!(tool.structured, refusal_of(&missing), "{outside}");
    }
    assert_eq!(
        read_position(&s.w, s.b, s.holder.id).await.0,
        0,
        "B did not move"
    );
    // the control: the unrestricted token moves B
    put(&full, s.b, json!({"last_read_seq": 2}))
        .await
        .expect(200);
    assert_eq!(read_position(&s.w, s.b, s.holder.id).await.0, 2);
}

async fn unread_items(w: &World, member: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2 \
            AND read_at IS NULL",
    )
    .bind(w.ws)
    .bind(member)
    .fetch_one(&w.su)
    .await
    .expect("count unread items")
}

/// L14 · 증보 D18 3 · D23: for a restricted {A} token an item in B, another person's item, a team
/// memory admin notice and a missing id are one 404 and nothing is read; an item in A is read and
/// `unreadCount` counts A only without admin notices (and matches `GET /inbox` for both restricted
/// and unrestricted tokens); the tool equals REST. An item in a channel the person left is that 404
/// for any token while the session still reads it and keeps counting admin notices (the app is
/// unchanged). The read-alls are the door's refusal
/// for a token and change nothing, while the session's read-all works.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R24)"]
async fn an_inbox_mark_is_my_item_inside_the_restriction_counts_inside_it_and_read_all_stays_closed(
) {
    let _guard = test_lock().await;
    let s = studio().await;
    s.plant_unread(s.a, "A", 20).await;
    s.plant_unread(s.b, "B", 10).await;
    let theirs =
        s.w.say(s.a, s.colleague.id, "서연의 글", Say::default())
            .await;
    let quote = Say {
        reply_to: Some(theirs),
        ..Say::default()
    };
    s.w.say(s.a, s.holder.id, "인용", quote).await;
    let item_in = |channel: Uuid, member: Uuid| {
        let w = &s.w;
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM inbox_item WHERE channel_id = $1 AND member_id = $2 \
                  AND read_at IS NULL ORDER BY created_at LIMIT 1",
            )
            .bind(channel)
            .bind(member)
            .fetch_one(&w.su)
            .await
            .expect("an unread item")
        }
    };
    let in_a = item_in(s.a, s.holder.id).await;
    let in_b = item_in(s.b, s.holder.id).await;
    let foreign = item_in(s.a, s.colleague.id).await;
    // MG7 retires rollout_required. Keep the positive control on a live admin notification.
    let bot = seed_managed_agent(&s.w.su, s.w.ws, s.holder.id, "inboxbot").await;
    let admin_notice: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_team_memory_notification \
           (workspace_id, recipient_member_id, kind, dedup_key, summary_line, agent_member_id) \
         VALUES ($1, $2, 'agent_default_reading', 'reading', '팀 기억을 읽어요.', $3) \
         RETURNING id",
    )
    .bind(s.w.ws)
    .bind(s.holder.id)
    .bind(bot.id)
    .fetch_one(&s.w.su)
    .await
    .expect("seed unread team memory admin notice");
    let full = s.full_card().await;
    let token =
        s.w.card(s.holder.id, &RESTRICTABLE_SCOPES, Some(&[s.a]))
            .await;
    let mark = |bearer: &str, item: Uuid| {
        let (w, bearer) = (&s.w, bearer.to_string());
        async move {
            let tail = format!("inbox/{item}/read");
            w.rest(Method::PUT, &tail, &bearer, None).await
        }
    };
    assert_eq!(unread_items(&s.w, s.holder.id).await, 4);

    let missing = mark(&token, Uuid::new_v4()).await;
    assert_eq!(missing.status, 404, "{missing:?}");
    for outside in [in_b, foreign, admin_notice] {
        assert_eq!(mark(&token, outside).await, missing, "{outside}");
        let args = json!({"itemId": outside});
        let tool = s.w.tool(&token, "oort_me_inbox_mark_read", args).await;
        assert_eq!(tool.structured, refusal_of(&missing), "{outside}");
    }
    assert_eq!(
        status_and_body(&mark(&full, admin_notice).await),
        status_and_body(&missing),
        "unrestricted dev token cannot mark a team memory admin notice read"
    );
    assert_eq!(unread_items(&s.w, s.holder.id).await, 4, "nothing was read");
    // review r1 (Acceptance 4): a query or a body is 400 for a token and reads nothing
    let body = json!({"read": true});
    for (tail, body) in [
        (format!("inbox/{in_a}/read?muted=show"), None),
        (format!("inbox/{in_a}/read"), Some(&body)),
    ] {
        let refused = s.w.rest(Method::PUT, &tail, &token, body).await;
        assert_eq!(refused.status, 400, "{tail}: {refused:?}");
        assert_eq!(refused.json()["error"]["code"], "dev_field_not_allowed");
    }
    assert_eq!(unread_items(&s.w, s.holder.id).await, 4, "nothing was read");

    let rest = mark(&token, in_a).await.expect(200).json();
    let tool =
        s.w.tool(&token, "oort_me_inbox_mark_read", json!({"itemId": in_a}))
            .await;
    assert!(!tool.is_error, "{tool:?}");
    assert_eq!(tool.structured, rest);
    assert_eq!(
        rest["unreadCount"], 1,
        "A's one item left, B's two and the admin notice not counted: {rest}"
    );
    let full_rest = mark(&full, in_a).await.expect(200).json();
    assert_eq!(
        full_rest["unreadCount"], 3,
        "unrestricted dev token counts A+B items only, never the admin notice: {full_rest}"
    );
    let full_list = s.w.get(&full, "inbox").await.expect(200).json();
    assert_eq!(
        full_rest["unreadCount"], full_list["unreadCount"],
        "L14 unreadCount must match GET inbox for the same developer token"
    );
    let session_list = s.w.get(&s.holder.jwt, "inbox").await.expect(200).json();
    assert_eq!(
        session_list["unreadCount"], 4,
        "control: full app session still counts the 3 unread items plus the 1 admin notice: {session_list}"
    );
    assert_eq!(unread_items(&s.w, s.holder.id).await, 3);

    // a channel the person left: closed to any token, still the session's own
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(s.b)
        .bind(s.holder.id)
        .execute(&s.w.su)
        .await
        .expect("leave B");
    let left = mark(&full, in_b).await;
    assert_eq!(status_and_body(&left), status_and_body(&missing));
    assert_eq!(unread_items(&s.w, s.holder.id).await, 3);
    // the control: the session's request, query and all, is served as before and keeps counting admin notices
    let session_tail = format!("inbox/{in_b}/read?muted=show");
    let session_read =
        s.w.rest(Method::PUT, &session_tail, &s.holder.jwt, None)
            .await
            .expect(200)
            .json();
    assert_eq!(
        session_read["unreadCount"], 2,
        "control: full app session counts A's 1 remaining item plus the 1 unread admin notice: {session_read}"
    );
    let notice_unread: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_team_memory_notification WHERE id = $1 AND read_at IS NULL",
    )
    .bind(admin_notice)
    .fetch_one(&s.w.su)
    .await
    .expect("check admin notice still unread");
    assert_eq!(
        notice_unread, 1,
        "dev token calls never marked admin notice read"
    );
    assert_eq!(unread_items(&s.w, s.holder.id).await, 2);

    // the read-alls: the door's refusal for a token, nothing changes; the session's works
    for tail in ["inbox/read-all", "threads/read-all"] {
        let refused = s.w.rest(Method::POST, tail, &full, None).await;
        assert_eq!(refused.status, 403, "{tail}: {refused:?}");
        assert_eq!(
            refused.json()["error"]["code"],
            "dev_route_not_allowed",
            "{tail}"
        );
    }
    assert_eq!(unread_items(&s.w, s.holder.id).await, 2);
    s.w.rest(Method::POST, "inbox/read-all", &s.holder.jwt, None)
        .await
        .expect(200);
    // A's last item is read; B's, hidden since the person left, is not consumed behind its back
    assert_eq!(unread_items(&s.w, s.holder.id).await, 1);
}

/// 증보 D25 · R27 · D29: the token's write budget is one counter for the send, the reaction and the
/// two read marks, on REST and through the tools — past a budget of four every write door is a 429
/// with `Retry-After` while a read is served; a guest cannot be issued either scope, and a member
/// turned guest loses both on the next request (the tools leave the list, reads stay).
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R27)"]
async fn the_write_budget_is_one_counter_for_send_reaction_and_marks_and_a_guest_cannot_write() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state.with_dev_access(budgets(1000, 1000, 4))).await;
    let message =
        s.w.say(s.a, s.colleague.id, "반응할 글", Say::default())
            .await;
    s.plant_unread(s.a, "A", 5).await;
    let item: Uuid = sqlx::query_scalar("SELECT id FROM inbox_item WHERE member_id = $1 LIMIT 1")
        .bind(s.holder.id)
        .fetch_one(&s.w.su)
        .await
        .expect("an item");
    let token = s.full_card().await;
    let react = json!({"messageId": message, "emoji": "👍", "action": "add"});
    let mark = json!({"channelId": s.a, "lastReadSeq": 1});
    let item_tail = format!("inbox/{item}/read");
    let read_state_tail = format!("channels/{}/read-state", s.a);
    s.w.rest(Method::PUT, &reaction_tail(message), &token, None)
        .await
        .expect(200);
    assert!(
        !s.w.tool(&token, "oort_me_react", react.clone())
            .await
            .is_error
    );
    assert!(
        !s.w.tool(&token, "oort_me_mark_read", mark.clone())
            .await
            .is_error
    );
    s.w.rest(Method::PUT, &item_tail, &token, None)
        .await
        .expect(200);
    let position = json!({"last_read_seq": 1});
    let over = [
        s.w.rest(Method::PUT, &reaction_tail(message), &token, None)
            .await,
        s.w.rest(Method::PUT, &read_state_tail, &token, Some(&position))
            .await,
        s.w.rest_send(&token, s.a, &message_body(Uuid::new_v4(), "다섯째"))
            .await,
        s.w.call(&token, "oort_me_react", react).await,
        s.w.call(&token, "oort_me_mark_read", mark).await,
        s.w.call(&token, "oort_me_inbox_mark_read", json!({"itemId": item}))
            .await,
    ];
    for refused in &over {
        assert_eq!(refused.status, 429, "{refused:?}");
        assert!(refused.retry_after() >= 1);
    }
    s.w.get(&token, "channels").await.expect(200);

    // guests: neither scope is issued
    let guest = s.w.person("guest", "게스트").await;
    let (ws, guest_id) = (s.w.ws, guest.id);
    for scope in ["dev:reactions:write", "dev:read-state:write"] {
        let refused = with_tenant_tx(&s.w.app, ws, move |conn| {
            Box::pin(async move {
                let card = NewDevCard {
                    label: "게스트 도구".to_string(),
                    tool: DevTool::Cli,
                    scopes: [&DEV_READ_ONLY_SCOPES[..], &[scope][..]]
                        .concat()
                        .iter()
                        .map(|scope| scope.to_string())
                        .collect(),
                    channel_ids: None,
                    expires_in_days: 30,
                };
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, guest_id, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("the card transaction");
        assert_eq!(
            refused.err(),
            Some(DevIssueError::RoleScopeDenied),
            "{scope}"
        );
    }
    // a member's full card works, then the member becomes a guest by a path that revokes nothing
    let m = studio().await;
    let target = m.w.say(m.a, m.colleague.id, "글", Say::default()).await;
    let member = m.w.person("member", "전환될 멤버").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(m.w.ws)
    .bind(m.a)
    .bind(member.id)
    .execute(&m.w.su)
    .await
    .expect("join A");
    let card = m.w.card(member.id, &DEV_SCOPES, None).await;
    m.w.rest(Method::PUT, &reaction_tail(target), &card, None)
        .await
        .expect(200);
    sqlx::query("UPDATE workspace_membership SET role = 'guest' WHERE member_id = $1")
        .bind(member.id)
        .execute(&m.w.su)
        .await
        .expect("the member becomes a guest");
    let position = json!({"last_read_seq": 1});
    for (method, tail, body) in [
        (Method::DELETE, reaction_tail(target), None),
        (
            Method::PUT,
            format!("channels/{}/read-state", m.a),
            Some(&position),
        ),
    ] {
        let refused = m.w.rest(method, &tail, &card, body).await;
        assert_eq!(
            (refused.status, refused.json()["error"]["code"].clone()),
            (403, json!("dev_scope_denied")),
            "{tail}"
        );
    }
    let listed = tool_names(&m.w.list(&card, Era::Legacy).await.expect(200).json());
    assert!(listed.contains("oort_me_read"), "{listed:?}");
    for tool in [
        "oort_me_react",
        "oort_me_mark_read",
        "oort_me_inbox_mark_read",
    ] {
        assert!(!listed.contains(tool), "{listed:?}");
    }
    assert_eq!(
        reactions_on(&m.w, target).await,
        1,
        "the guest's call removed nothing"
    );
}

/// Review r1 H1, the handler's own layer: whatever the body held, a connection's read reaches the
/// cursor as background and leaves the mark as it was — called past the gate, so this holds
/// without it. The session's same bodies still set and clear the mark.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R24)"]
async fn a_connections_read_is_pinned_to_background_by_the_handler_itself() {
    use axum::extract::{Path, State};
    use axum::{Extension, Json};
    use momo_server::dev_credential::DevCredential;
    use momo_server::dto::UpdateReadStateRequestDto;

    let _guard = test_lock().await;
    let s = studio().await;
    for body in ["하나", "둘", "셋"] {
        s.w.say(s.a, s.colleague.id, body, Say::default()).await;
    }
    let tail = format!("channels/{}/read-state", s.a);
    let marked = json!({"last_read_seq": 1, "mark_unread_before_seq": 2});
    s.w.rest(Method::PUT, &tail, &s.holder.jwt, Some(&marked))
        .await
        .expect(200);
    let state = AppState::new(
        s.w.app.clone(),
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let principal = momo_auth::Principal {
        member_id: s.holder.id,
        workspace_id: s.w.ws,
        token_id: None,
        scopes: Vec::new(),
        kind: momo_auth::PrincipalKind::Human,
    };
    let card = Uuid::new_v4();
    let marker = DevCredential {
        token_id: card,
        connection_id: card,
        form: momo_auth::DevForm::Card,
        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
        capped_scopes: Vec::new(),
        channel_ids: None,
    };
    let call = |marker: Option<DevCredential>, body: Value| {
        let (state, principal) = (state.clone(), principal.clone());
        let path = (s.w.ws.to_string(), s.a.to_string());
        async move {
            let request: UpdateReadStateRequestDto =
                serde_json::from_value(body).expect("a read-state body");
            let _served = momo_server::routes::read_state::update(
                State(state),
                Extension(principal),
                Path(path),
                marker.map(Extension),
                Ok(Json(request)),
            )
            .await
            .expect("the read is served");
        }
    };
    for body in [
        json!({"last_read_seq": 3, "read_intent": "explicit_open"}),
        json!({"last_read_seq": 3, "mark_unread_before_seq": 3}),
    ] {
        call(Some(marker.clone()), body.clone()).await;
        let position = read_position(&s.w, s.a, s.holder.id).await;
        assert_eq!(position, (3, Some(2)), "{body}");
    }
    // the control: the same bodies without the marker set and clear the mark
    call(
        None,
        json!({"last_read_seq": 3, "mark_unread_before_seq": 3}),
    )
    .await;
    assert_eq!(read_position(&s.w, s.a, s.holder.id).await, (3, Some(3)));
    call(
        None,
        json!({"last_read_seq": 3, "read_intent": "explicit_open"}),
    )
    .await;
    assert_eq!(read_position(&s.w, s.a, s.holder.id).await, (3, None));
}

/// Review r1 (승격 전 1): the write budget is the **connection**'s — a login lineage that spent its
/// budget is still over it after a refresh hands it a new access row, while another lineage of
/// the same person writes.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R27)"]
async fn a_login_connection_keeps_its_write_budget_across_a_refresh() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state.with_dev_access(budgets(1000, 1000, 3))).await;
    let message =
        s.w.say(s.a, s.colleague.id, "반응할 글", Say::default())
            .await;
    let login = || {
        let (app, ws, holder) = (s.w.app.clone(), s.w.ws, s.holder.id);
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let login = momo_auth::NewDevLogin {
                        label: "oort CLI".to_string(),
                        tool: DevTool::Cli,
                        client: "oort-cli".to_string(),
                        device_name: None,
                        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
                        channel_ids: None,
                    };
                    momo_auth::issue_dev_login_in_tx(conn, ws, holder, &login, DEV_FIXED_POLICY)
                        .await
                        .map_err(DbError::from)
                })
            })
            .await
            .expect("the issuing transaction")
            .expect("a login is issuable to an admin")
        }
    };
    let first = login().await;
    let react = json!({"messageId": message, "emoji": "👍", "action": "add"});
    s.w.rest(Method::PUT, &reaction_tail(message), &first.access, None)
        .await
        .expect(200);
    let tool =
        s.w.tool(&first.access, "oort_me_react", react.clone())
            .await;
    assert!(!tool.is_error, "{tool:?}");
    let tail = format!("channels/{}/read-state", s.a);
    let position = json!({"last_read_seq": 0});
    s.w.rest(Method::PUT, &tail, &first.access, Some(&position))
        .await
        .expect(200);

    let (ws, refresh) = (s.w.ws, first.refresh.clone());
    let rotated = with_tenant_tx(&s.w.app, ws, move |conn| {
        Box::pin(async move {
            momo_auth::rotate_dev_refresh_in_tx(conn, ws, &refresh, DEV_FIXED_POLICY)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .expect("the rotating transaction");
    let momo_auth::DevRotation::Rotated(next) = rotated else {
        panic!("the refresh did not rotate");
    };
    assert_ne!(
        next.access_token_id, first.access_token_id,
        "a new access row"
    );
    assert_eq!(next.session_id, first.session_id, "the same connection");
    let over = [
        s.w.rest(Method::PUT, &reaction_tail(message), &next.access, None)
            .await,
        s.w.rest(Method::PUT, &tail, &next.access, Some(&position))
            .await,
        s.w.call(&next.access, "oort_me_react", react.clone()).await,
    ];
    for refused in &over {
        assert_eq!(refused.status, 429, "{refused:?}");
    }
    // the control: another lineage of the same person is its own connection
    let other = login().await;
    s.w.rest(Method::PUT, &reaction_tail(message), &other.access, None)
        .await
        .expect(200);
}

/// 증보 D22 · D25 (merge of #7230): a login connection's DM open through the tool and its REST
/// sends spend one write budget, across a refresh — with a budget of three, a tool open and a REST
/// send by the first access row and a REST send by the refreshed one exhaust it, and then the
/// tool's open and a REST send are both 429; another lineage of the same person is served.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 증보 R27)"]
async fn a_login_connections_dm_open_and_rest_send_share_one_write_budget_across_a_refresh() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state.with_dev_access(budgets(1000, 1000, 3))).await;
    let login = || {
        let (app, ws, holder) = (s.w.app.clone(), s.w.ws, s.holder.id);
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let login = momo_auth::NewDevLogin {
                        label: "oort CLI".to_string(),
                        tool: DevTool::Cli,
                        client: "oort-cli".to_string(),
                        device_name: None,
                        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
                        channel_ids: None,
                    };
                    momo_auth::issue_dev_login_in_tx(conn, ws, holder, &login, DEV_FIXED_POLICY)
                        .await
                        .map_err(DbError::from)
                })
            })
            .await
            .expect("the issuing transaction")
            .expect("a login is issuable to an admin")
        }
    };
    let first = login().await;
    let opened =
        s.w.tool(
            &first.access,
            "oort_me_dm_open",
            json!({"memberId": s.third.id}),
        )
        .await;
    assert!(!opened.is_error, "{opened:?}");
    s.w.rest_send(&first.access, s.a, &message_body(Uuid::new_v4(), "하나"))
        .await
        .expect(201);

    let (ws, refresh) = (s.w.ws, first.refresh.clone());
    let rotated = with_tenant_tx(&s.w.app, ws, move |conn| {
        Box::pin(async move {
            momo_auth::rotate_dev_refresh_in_tx(conn, ws, &refresh, DEV_FIXED_POLICY)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .expect("the rotating transaction");
    let momo_auth::DevRotation::Rotated(next) = rotated else {
        panic!("the refresh did not rotate");
    };
    assert_eq!(next.session_id, first.session_id, "the same connection");
    s.w.rest_send(&next.access, s.a, &message_body(Uuid::new_v4(), "둘"))
        .await
        .expect(201);
    let tool_over =
        s.w.call(
            &next.access,
            "oort_me_dm_open",
            json!({"memberId": s.colleague.id}),
        )
        .await;
    let rest_over =
        s.w.rest_send(&next.access, s.a, &message_body(Uuid::new_v4(), "셋"))
            .await;
    for refused in [&tool_over, &rest_over] {
        assert_eq!(refused.status, 429, "{refused:?}");
        assert!(refused.retry_after() >= 1);
    }
    // the control: another lineage of the same person is its own connection
    let other = login().await;
    let served =
        s.w.tool(
            &other.access,
            "oort_me_dm_open",
            json!({"memberId": s.colleague.id}),
        )
        .await;
    assert!(!served.is_error, "{served:?}");
}

const WORK_SCOPES: [&str; 3] = ["dev:identity", "dev:work:read", "dev:work:write"];

fn work_body(channel: Uuid, key: &str) -> Value {
    json!({"title":"PRIVATE-WORK-TITLE", "homeChannelId":channel, "clientRequestId":key})
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R24, R26)"]
async fn work_channels_bound_the_page_counts_read_close_and_replay() {
    let _guard = test_lock().await;
    let s = studio().await;
    let w = &s.w;
    let token = w.card(s.holder.id, &WORK_SCOPES, Some(&[s.a])).await;
    let reader = w.card(s.holder.id, &WORK_SCOPES[..2], Some(&[s.a])).await;
    assert_eq!(
        tool_names(&w.list(&reader, Era::Modern).await.expect(200).json()),
        names(&["oort_me_whoami", "oort_me_work_list", "oort_me_work_get"])
    );
    let hidden = work_body(s.b, "app-key");
    let app = w
        .rest(Method::POST, "work-items", &s.holder.jwt, Some(&hidden))
        .await;
    let original = app.expect(201).json();
    assert_eq!(original["workItem"]["number"], 1);
    assert_eq!(original["workItem"].get("createdVia"), Some(&Value::Null));
    let page = w.tool(&token, "oort_me_work_list", json!({})).await;
    assert_eq!(page.structured["workItems"], json!([]));
    assert_eq!(page.structured["counts"], json!({"open":0,"done":0}));
    assert_eq!(
        page.structured,
        w.get(&token, "work-items").await.expect(200).json()
    );

    for (tool, suffix, body, args) in [
        ("oort_me_work_get", "", None, json!({"number":1})),
        (
            "oort_me_work_close",
            "/close",
            Some(json!({"state":"done"})),
            json!({"number":1,"state":"done"}),
        ),
    ] {
        let method = if body.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let missing = w
            .rest(
                method.clone(),
                &format!("work-items/99{suffix}"),
                &token,
                body.as_ref(),
            )
            .await;
        let outside = w
            .rest(
                method,
                &format!("work-items/1{suffix}"),
                &token,
                body.as_ref(),
            )
            .await;
        assert_eq!(outside.expect(404).body, missing.expect(404).body);
        let refused = w.tool(&token, tool, args).await;
        assert!(refused.is_error);
        assert_eq!(refused.structured, refusal_of(&missing));
    }
    let missing = w
        .rest(
            Method::POST,
            "work-items",
            &token,
            Some(&work_body(Uuid::new_v4(), "missing")),
        )
        .await;
    let denied = w
        .rest(Method::POST, "work-items", &token, Some(&hidden))
        .await;
    assert_eq!(denied.expect(404).body, missing.expect(404).body);
    for body in [hidden, work_body(s.b, "fresh"), work_body(s.a, "app-key")] {
        let refused = w.tool(&token, "oort_me_work_create", body).await;
        assert!(refused.is_error);
        assert_eq!(refused.structured["status"], 404);
        assert!(!refused
            .structured
            .to_string()
            .contains("PRIVATE-WORK-TITLE"));
    }

    let visible = work_body(s.a, "other");
    let created = w.tool(&token, "oort_me_work_create", visible).await;
    assert_eq!(created.structured["workItem"]["number"], 2);
    assert_eq!(
        w.get(&reader, "work-items/2").await.expect(200).json(),
        created.structured
    );
    w.rest(
        Method::POST,
        "work-items",
        &reader,
        Some(&work_body(s.a, "forbidden")),
    )
    .await
    .expect(403);
    w.rest(
        Method::POST,
        "work-items/2/close",
        &reader,
        Some(&json!({"state":"done"})),
    )
    .await
    .expect(403);
    w.rest(
        Method::POST,
        "work-items",
        &s.holder.jwt,
        Some(&work_body(s.b, "newer")),
    )
    .await
    .expect(201);
    let page = w
        .tool(&token, "oort_me_work_list", json!({"limit":1}))
        .await;
    assert_eq!(page.structured["counts"], json!({"open":1,"done":0}));
    assert_eq!(page.structured["workItems"][0]["number"], 2);
    assert_eq!(page.structured["workItems"][0]["createdVia"], "dev");
    assert!(page.structured.get("nextCursor").is_none());
    assert_eq!(
        w.tool(&token, "oort_me_work_get", json!({"number":2}))
            .await
            .structured,
        created.structured
    );
    let app_closed = w
        .rest(
            Method::POST,
            "work-items/1/close",
            &s.holder.jwt,
            Some(&json!({"state":"done"})),
        )
        .await;
    assert_eq!(
        app_closed.expect(200).json()["workItem"].get("closedVia"),
        Some(&Value::Null)
    );
    assert_eq!(
        w.get(&token, "work-items").await.expect(200).json()["counts"]["done"],
        0
    );

    // Losing the seat revokes access to both the item and its creation key.
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3")
        .bind(w.ws).bind(s.a).bind(s.holder.id).execute(&w.su).await.unwrap();
    w.get(&token, "work-items/2").await.expect(404);
    w.rest(
        Method::POST,
        "work-items",
        &s.holder.jwt,
        Some(&work_body(s.b, "other")),
    )
    .await
    .expect(404);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 R26, R29)"]
async fn keyed_work_has_one_number_authenticated_origins_and_no_approval() {
    let _guard = test_lock().await;
    let s = studio().await;
    let w = &s.w;
    let (id, token) = w.card_row(s.holder.id, &WORK_SCOPES, None).await;
    let body = work_body(s.a, "private-retry-key");
    let missing = w
        .call(
            &token,
            "oort_me_work_create",
            without(body.clone(), "clientRequestId"),
        )
        .await;
    assert_eq!(missing.json()["error"]["code"], -32602);
    let (first, second) = tokio::join!(
        w.tool(&token, "oort_me_work_create", body.clone()),
        w.rest(Method::POST, "work-items", &token, Some(&body)),
    );
    assert!(!first.is_error);
    assert_eq!(second.expect(201).json(), first.structured);
    let item = &first.structured["workItem"];
    assert_eq!(item["number"], 1);
    assert_eq!(item["createdVia"], "dev");
    assert_eq!(item.get("closedVia"), Some(&Value::Null));
    for key in [
        "requestedByMemberId",
        "createdByMemberId",
        "assigneeMemberId",
        "onBehalfOfMemberId",
    ] {
        assert_eq!(item[key], json!(s.holder.id));
    }
    assert_eq!(
        w.rest(Method::POST, "work-items", &s.holder.jwt, Some(&body))
            .await
            .expect(201)
            .json(),
        first.structured
    );
    let counter: i64 =
        sqlx::query_scalar("SELECT last_number FROM work_item_counter WHERE workspace_id=$1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(counter, 1);
    assert_eq!(audit_rows_of(w, "work_item.created").await, 1);
    let mut different = body.clone();
    different["title"] = json!("renamed");
    w.rest(Method::POST, "work-items", &token, Some(&different))
        .await
        .expect(409);
    w.rest(
        Method::POST,
        "work-items",
        &token,
        Some(&work_body(s.b, "private-retry-key")),
    )
    .await
    .expect(409);
    w.rest(
        Method::PATCH,
        "work-items/1",
        &s.holder.jwt,
        Some(&json!({"title":"renamed","description":"PRIVATE-WORK-DESCRIPTION"})),
    )
    .await
    .expect(200);
    assert_eq!(
        w.tool(&token, "oort_me_work_create", body.clone())
            .await
            .structured["workItem"]["title"],
        "renamed"
    );
    w.rest(Method::POST, "work-items", &token, Some(&different))
        .await
        .expect(409);

    let other = w
        .rest(Method::POST, "work-items", &s.colleague.jwt, Some(&body))
        .await;
    assert_eq!(other.expect(201).json()["workItem"]["number"], 2);
    let done = json!({"state":"done"});
    w.rest(Method::POST, "work-items/2/close", &token, Some(&done))
        .await
        .expect(403);
    w.rest(
        Method::POST,
        "work-items/2/close",
        &s.holder.jwt,
        Some(&done),
    )
    .await
    .expect(200);
    let bot = seed_managed_agent(&w.su, w.ws, s.holder.id, "workbot")
        .await
        .id;
    w.pending_approval(s.a, bot, "pending").await;
    let approval: Uuid =
        sqlx::query_scalar("SELECT id FROM approval WHERE workspace_id=$1 AND requested_by=$2")
            .bind(w.ws)
            .bind(bot)
            .fetch_one(&w.su)
            .await
            .unwrap();
    w.rest(
        Method::POST,
        &format!("approvals/{approval}/decision"),
        &token,
        Some(&json!({"decision":"approve"})),
    )
    .await
    .expect(403);
    let args = json!({"number":1,"state":"cancelled"});
    let closed = w.tool(&token, "oort_me_work_close", args.clone()).await;
    assert_eq!(closed.structured["workItem"]["closedVia"], "dev");
    assert_eq!(closed.structured["workItem"]["createdVia"], "dev");
    assert_eq!(
        closed.structured,
        w.get(&s.holder.jwt, "work-items/1")
            .await
            .expect(200)
            .json()
    );
    assert_eq!(
        w.tool(&token, "oort_me_work_close", args).await.structured["status"],
        409
    );
    let still_pending: bool = sqlx::query_scalar("SELECT status='pending' AND decided_by IS NULL FROM approval WHERE workspace_id=$1 AND id=$2")
        .bind(w.ws).bind(approval).fetch_one(&w.su).await.unwrap();
    assert!(still_pending);
    let details: Vec<Value> = sqlx::query_scalar("SELECT detail FROM audit_log WHERE workspace_id=$1 AND via_token_id=$2 AND action IN ('work_item.created','work_item.closed')")
        .bind(w.ws).bind(id).fetch_all(&w.su).await.unwrap();
    assert_eq!(details.len(), 2);
    for detail in details {
        assert_eq!(without(detail, "schema"), json!({"connection_id":id}));
    }
    let logs: String = sqlx::query_scalar(
        "SELECT string_agg(detail::text, ' ') FROM audit_log WHERE workspace_id=$1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    for private in [
        "PRIVATE-WORK-TITLE",
        "PRIVATE-WORK-DESCRIPTION",
        "private-retry-key",
    ] {
        assert!(!logs.contains(private));
    }
    let ws = w.ws;
    let foreign = seed_workspace(&w.su).await;
    let hidden = with_tenant_tx(&w.app, foreign, move |conn| Box::pin(async move {
        Ok::<_,DbError>(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM work_item WHERE workspace_id=$1 AND created_via='dev' AND closed_via='dev'").bind(ws).fetch_one(conn).await?)
    })).await.unwrap();
    assert_eq!(hidden, 0);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0216 D25)"]
async fn work_writes_spend_the_same_member_and_connection_budgets_on_both_doors() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state.with_dev_access(budgets(1000, 1000, 2))).await;
    let token = s.full_card().await;
    s.w.rest(
        Method::POST,
        "work-items",
        &token,
        Some(&work_body(s.a, "first")),
    )
    .await
    .expect(201);
    let close =
        s.w.tool(
            &token,
            "oort_me_work_close",
            json!({"number":1,"state":"done"}),
        )
        .await;
    assert!(!close.is_error);
    s.w.call(&token, "oort_me_work_create", work_body(s.a, "over"))
        .await
        .expect(429);
    s.w.rest_send(&token, s.a, &message_body(Uuid::new_v4(), "over"))
        .await
        .expect(429);
    s.w.get(&token, "work-items/1").await.expect(200);

    let s = studio_with(|state| {
        state.with_rate_limit(RateLimitConfig {
            work_item_create_per_member_limit: 2,
            ..RateLimitConfig::default()
        })
    })
    .await;
    let token = s.full_card().await;
    s.w.rest(
        Method::POST,
        "work-items",
        &s.holder.jwt,
        Some(&work_body(s.a, "app")),
    )
    .await
    .expect(201);
    let second =
        s.w.tool(&token, "oort_me_work_create", work_body(s.a, "tool"))
            .await;
    assert_eq!(second.structured["workItem"]["number"], 2);
    s.w.rest(
        Method::POST,
        "work-items",
        &token,
        Some(&work_body(s.a, "third")),
    )
    .await
    .expect(429);
    s.w.call(&token, "oort_me_work_create", work_body(s.a, "fourth"))
        .await
        .expect(429);
    assert_eq!(audit_rows_of(&s.w, "work_item.created").await, 2);
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7453)"]
async fn call_history_is_one_closed_verdict_per_rest_or_mcp_call() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state.with_dev_access(budgets(100, 200, 1))).await;
    let w = &s.w;
    let (id, token) = w.card_row(s.holder.id, &DEV_SCOPES, None).await;
    let (limited_id, limited) = w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    let args = json!({"channelId": s.a, "clientMsgId": Uuid::new_v4(), "body": "body7453"});
    let query = json!({"query": "query7453"});
    let search = search_tail("q=query7453");
    let dm = json!({"memberId": s.third.id});
    w.call(&limited, "oort_me_dm_open", dm.clone())
        .await
        .expect(400);
    w.call(&limited, "unknown7453", dm.clone())
        .await
        .expect(400);
    w.get(&limited, &search).await.expect(403);
    w.get(&token, &search).await.expect(200);
    w.list(&token, Era::Legacy).await.expect(200);
    assert!(!w.tool(&token, "oort_me_post", args.clone()).await.is_error);
    w.call(&token, "oort_me_post", args.clone())
        .await
        .expect(429);
    w.rest_send(&token, s.a, &args).await.expect(429);
    // An HTTP 200 tool error is not a successful read.
    assert!(
        w.tool(&token, "oort_me_read", json!({"channelId": s.c}))
            .await
            .is_error
    );

    sqlx::query(
        "INSERT INTO workspace_dev_access_policy (workspace_id, policy, allowed_scopes)
                 VALUES ($1, 'members', ARRAY['dev:identity']::text[])",
    )
    .bind(w.ws)
    .execute(&w.su)
    .await
    .unwrap();
    w.get(&token, &search).await.expect(403);
    w.call_in(&token, Era::Modern, "oort_me_search", query.clone())
        .await
        .expect(400);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(s.holder.id)
    .execute(&w.su)
    .await
    .unwrap();
    w.get(&token, &search).await.expect(403);
    w.call(&token, "oort_me_search", query).await.expect(400);

    // DevResolution::PolicyDenied branches: guest toggle off, admins-only switch, workspace off.
    sqlx::query(
        "UPDATE workspace_dev_access_policy SET guests_allowed = false WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .execute(&w.su)
    .await
    .unwrap();
    w.get(&token, &search).await.expect(403);
    w.call(&token, "oort_me_whoami", json!({}))
        .await
        .expect(403);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(s.holder.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_dev_access_policy
            SET policy = 'admins', allowed_scopes = NULL, guests_allowed = true
          WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .execute(&w.su)
    .await
    .unwrap();
    w.get(&token, &search).await.expect(403);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(s.holder.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_dev_access_policy SET policy = 'off' WHERE workspace_id = $1")
        .bind(w.ws)
        .execute(&w.su)
        .await
        .unwrap();
    w.get(&token, &search).await.expect(403);

    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(c) FROM dev_credential_call c WHERE workspace_id = $1 ORDER BY called_at",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    let all = json!(rows).to_string();
    for marker in [
        "body7453",
        "query7453",
        "unknown7453",
        &s.a.to_string(),
        &s.third.id.to_string(),
        &token[token.len() - 12..],
        &limited[limited.len() - 12..],
    ] {
        assert!(!all.contains(marker), "private data entered the call table");
    }
    let expected = [
        (limited_id, "oort_me_dm_open", "scope_denied"),
        (
            limited_id,
            "GET /v1/workspaces/{ws}/search/messages",
            "scope_denied",
        ),
        (id, "GET /v1/workspaces/{ws}/search/messages", "success"),
        (id, "POST /v1/mcp/me", "success"),
        (id, "oort_me_post", "success"),
        (id, "oort_me_post", "rate_limited"),
        (
            id,
            "POST /v1/workspaces/{ws}/channels/{ch}/messages",
            "rate_limited",
        ),
        (
            id,
            "GET /v1/workspaces/{ws}/search/messages",
            "scope_capped",
        ),
        (id, "oort_me_search", "scope_capped"),
        (id, "GET /v1/workspaces/{ws}/search/messages", "role_denied"),
        (id, "oort_me_search", "role_denied"),
        (id, "GET /v1/workspaces/{ws}/search/messages", "role_denied"),
        (id, "POST /v1/mcp/me", "role_denied"),
        (id, "GET /v1/workspaces/{ws}/search/messages", "role_denied"),
        (id, "GET /v1/workspaces/{ws}/search/messages", "role_denied"),
    ];
    assert_eq!(rows.len(), expected.len());
    for (row, (credential, name, result)) in rows.iter().zip(expected) {
        assert_eq!(
            *row,
            json!({"workspace_id": w.ws, "credential_id": credential,
            "name": name, "result": result, "called_at": row["called_at"].as_str().unwrap()})
        );
    }
    for (name, result) in [("unknown7453", "success"), ("oort_me_post", "unknown7453")] {
        let err = sqlx::query(
            "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at)
                               VALUES ($1, $2, $3, $4, now())",
        )
        .bind(w.ws)
        .bind(id)
        .bind(name)
        .bind(result)
        .execute(&w.su)
        .await
        .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514")
        );
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7453)"]
async fn the_hourly_call_budget_stops_only_diagnostics() {
    let _guard = test_lock().await;
    let budget = std::sync::Arc::new(momo_server::rate_limit::CallTraceBudget::default());
    let s = studio_with(|mut state| {
        state.dev_call_budget = budget.clone();
        state
    })
    .await;
    let (id, card) = s.w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    for _ in 0..239 {
        assert!(budget.admit(id).allowed);
    }
    s.w.get(&card, "channels").await.expect(200);
    assert!(!s.w.tool(&card, "oort_me_whoami", json!({})).await.is_error);
    let other = s.full_card().await;
    assert!(!s.w.tool(&other, "oort_me_whoami", json!({})).await.is_error);
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM dev_credential_call WHERE workspace_id = $1 ORDER BY called_at",
    )
    .bind(s.w.ws)
    .fetch_all(&s.w.su)
    .await
    .unwrap();
    assert_eq!(
        names,
        ["GET /v1/workspaces/{ws}/channels", "oort_me_whoami"]
    );
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7453)"]
async fn diagnostic_timeout_or_db_failure_never_changes_call_response() {
    let _guard = test_lock().await;
    let s = studio_with(|state| state).await;
    let w = &s.w;

    // 1. Immediate DB failure inside append_in_tx: 'infinity' + 1us stays 'infinity' and hits
    //    PRIMARY KEY (23505). Both REST and MCP calls must still return their exact 200 answers.
    let (err_id, err_card) = w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    sqlx::query(
        "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at)
         VALUES ($1, $2, 'oort_me_whoami', 'success', 'infinity'::timestamptz)",
    )
    .bind(w.ws)
    .bind(err_id)
    .execute(&w.su)
    .await
    .unwrap();
    let rest_reply = w.get(&err_card, "channels").await;
    rest_reply.expect(200);
    assert!(rest_reply.json()["channels"].is_array());
    let whoami = w.tool(&err_card, "oort_me_whoami", json!({})).await;
    assert!(!whoami.is_error);
    assert_eq!(whoami.structured["memberId"], s.holder.id.to_string());
    let err_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2",
    )
    .bind(w.ws)
    .bind(err_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(err_rows, 1);

    // 2. Diagnostic write blocked past 2s: hold the per-connection advisory lock on a separate
    //    connection so append_in_tx stalls and hits the 2s timeout while the call stays 200.
    let (slow_id, slow_card) = w.card_row(s.holder.id, &DEV_READ_ONLY_SCOPES, None).await;
    let lock_key = format!("dev-call:{}:{slow_id}", w.ws);
    let mut locker = w.su.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(hashtextextended($1, 0))")
        .bind(&lock_key)
        .execute(&mut *locker)
        .await
        .unwrap();
    let started = std::time::Instant::now();
    let slow_reply = w.get(&slow_card, "channels").await;
    let elapsed = started.elapsed();
    let _ = sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
        .bind(&lock_key)
        .execute(&mut *locker)
        .await;
    slow_reply.expect(200);
    assert!(slow_reply.json()["channels"].is_array());
    assert!(
        elapsed >= std::time::Duration::from_secs(2) && elapsed < std::time::Duration::from_secs(5),
        "expected 2s diagnostic timeout, took {elapsed:?}"
    );
    let slow_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2",
    )
    .bind(w.ws)
    .bind(slow_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(slow_rows, 0);
}

#[path = "common/ai_consent.rs"]
mod ai_consent;

/// ADR-0251 5절: 개발자 연결과 도구도 그 사람의 허락을 확인하고, 대신 허락하지 못해요.
/// Falsified by: a road of a developer's key that skips the check in `deliver_message_via_in_tx`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_developers_key_calls_an_agent_only_where_its_person_allowed() {
    let _guard = test_lock().await;
    momo_test_support::ensure_schema_and_roles();
    let consent = ai_consent::switched_on(&momo_test_support::momo_app_pool().await).await;
    let s = studio_with(move |state| state.with_ai_consent(consent)).await;
    ai_consent::team_sends_to_openai(&s.w.su, s.w.ws, s.holder.id).await;
    let agent = Uuid::new_v4();
    for sql in [
        "INSERT INTO member (id,workspace_id,kind,display_name,handle) VALUES ($1,$2,'agent','helper','helper')",
        "INSERT INTO agent (member_id,workspace_id,model,base_url) VALUES ($1,$2,'hermes-agent','https://managed.invalid/v1')",
        "INSERT INTO workspace_membership (member_id,workspace_id,role) VALUES ($1,$2,'member')",
    ] {
        let made = sqlx::query(sql).bind(agent).bind(s.w.ws);
        made.execute(&s.w.su).await.expect("an agent");
    }
    sqlx::query("INSERT INTO membership (workspace_id,channel_id,member_id) VALUES ($1,$2,$3)")
        .bind(s.w.ws)
        .bind(s.a)
        .bind(agent)
        .execute(&s.w.su)
        .await
        .expect("a seat");
    let key = s.w.card(s.holder.id, &DEV_SCOPES, None).await;
    let before = s.w.ledger(s.a).await;
    let text = "@helper 요약해 줘";
    let id = Uuid::new_v4();
    let refused = s.w.rest_send(&key, s.a, &message_body(id, text)).await;
    refused.expect(409);
    let expected = ai_consent::refusal(&[ai_consent::OPENAI]);
    assert_eq!(refused.json(), expected);
    let post = json!({"channelId": s.a, "clientMsgId": id, "body": text});
    let tool = s.w.tool(&key, "oort_me_post", post.clone()).await;
    assert!(tool.is_error, "{tool:?}");
    assert_eq!(tool.structured["error"], expected["error"], "{tool:?}");
    assert_eq!(s.w.ledger(s.a).await, before);

    // 열쇠로는 본인 대신 허락할 수 없어요.
    let answers = json!({"surface": "settings", "locale": "ko", "choices": [
        {"key": ai_consent::OPENAI, "noticeVersion": 1, "allowed": true, "expectedAt": null}]});
    let put =
        s.w.rest(Method::PUT, "members/me/ai-consents", &key, Some(&answers))
            .await;
    put.expect(403);
    ai_consent::answer(&s.w.su, s.w.ws, s.colleague.id, ai_consent::OPENAI, true).await;
    let still = s.w.tool(&key, "oort_me_post", post.clone()).await;
    assert!(still.is_error, "{still:?}");

    ai_consent::answer(&s.w.su, s.w.ws, s.holder.id, ai_consent::OPENAI, true).await;
    for _ in 0..2 {
        let sent = s.w.tool(&key, "oort_me_post", post.clone()).await;
        assert!(!sent.is_error, "{sent:?}");
    }
    let sent: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE client_msg_id=$1")
        .bind(id)
        .fetch_one(&s.w.su)
        .await
        .expect("count");
    assert_eq!(sent, 1);
}
