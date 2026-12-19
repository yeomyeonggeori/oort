//! #1931 / BT-3 — the `channel=` search scope over real HTTP + real Postgres.
//!
//! Red proofs:
//!   1. a channel-scoped search returns that channel's hits and no others, while
//!      the same query without the parameter still returns both channels'
//!   2. a channel the caller is not a member of is **404** — the same 404 a
//!      channel id that does not exist gets, so neither answer is a membership
//!      oracle
//!   3. a cursor minted under one scope is refused under another (400), in both
//!      directions, and the un-swapped cursor still pages
//!   4. `q`, `limit` and the workspace-scope 403 hold unchanged under `channel=`
//!   5. an agent bearer is 403 — search is absent from the agent allow-list, and
//!      #1931 does not change that
//!
//! `#[ignore]` — needs a real Postgres. Gate PG is the 15432 convention:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:15432/momo \
//!   cargo test -p momo-server --test search_scope_conformance_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use chrono::{DateTime, Utc};
use common::{login, start_server, TEST_PASSWORD};
use momo_db::{sqlx, with_tenant_tx, PgPool};
use momo_messaging::{search_messages_within, ChannelRestriction, SearchFilters, SearchScope};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

/// The needle every fixture message carries, so a scope that is ignored is
/// visible as an extra hit rather than as a missing one.
const NEEDLE: &str = "scoped-needle";

struct Human {
    id: Uuid,
    email: String,
}

/// Two channels the seeker belongs to and one they do not, every one of them
/// holding the same needle.
///
/// The needle has to be in **all three**: a `channel=` that is parsed and then
/// dropped would still pass a fixture where only the scoped channel matches, and
/// a 404 for `stranger` would look right even if the route had merely found
/// nothing to return.
struct Fixture {
    workspace: Uuid,
    other_workspace: Uuid,
    seeker: Human,
    outsider: Human,
    agent: Uuid,
    here: Uuid,
    elsewhere: Uuid,
    stranger: Uuid,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

async fn seed_human(su: &PgPool, workspace: Uuid, handle: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@search-scope.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(handle)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(id)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent membership");
    agent
}

async fn seed_public_channel(su: &PgPool, workspace: Uuid, created_by: Uuid, name: &str) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, 'public', $3, '', $4)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("{name}-{}", &channel.simple().to_string()[..8]))
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    channel
}

async fn seed_channel_membership(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member')",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("seed channel membership");
}

async fn seed_message(su: &PgPool, workspace: Uuid, channel: Uuid, author: Uuid, body: &str) {
    sqlx::query("UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1")
        .bind(channel)
        .execute(su)
        .await
        .expect("bump seq");
    let seq: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("seq");
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) \
         VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(Uuid::new_v4())
    .bind(workspace)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("seed message");
}

async fn seed(su: &PgPool, hint: &str) -> Fixture {
    let workspace = seed_workspace(su, hint).await;
    let other_workspace = seed_workspace(su, &format!("{hint}-b")).await;
    let seeker = seed_human(
        su,
        workspace,
        &format!("sk-{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let owner = seed_human(
        su,
        workspace,
        &format!("ow-{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let outsider = seed_human(
        su,
        other_workspace,
        &format!("os-{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let agent = seed_agent(su, workspace, seeker.id).await;

    let here = seed_public_channel(su, workspace, seeker.id, "here").await;
    let elsewhere = seed_public_channel(su, workspace, seeker.id, "elsewhere").await;
    let stranger = seed_public_channel(su, workspace, owner.id, "stranger").await;
    seed_channel_membership(su, workspace, here, seeker.id).await;
    seed_channel_membership(su, workspace, elsewhere, seeker.id).await;
    seed_channel_membership(su, workspace, stranger, owner.id).await;

    // Two hits in `here` so the scope can be paged, one in each sibling so an
    // ignored scope shows up as a larger page.
    seed_message(su, workspace, here, seeker.id, &format!("{NEEDLE} alpha")).await;
    seed_message(su, workspace, here, seeker.id, &format!("{NEEDLE} bravo")).await;
    seed_message(
        su,
        workspace,
        elsewhere,
        seeker.id,
        &format!("{NEEDLE} charlie"),
    )
    .await;
    seed_message(
        su,
        workspace,
        stranger,
        owner.id,
        &format!("{NEEDLE} delta - unreadable"),
    )
    .await;

    Fixture {
        workspace,
        other_workspace,
        seeker,
        outsider,
        agent,
        here,
        elsewhere,
        stranger,
    }
}

async fn agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{workspace}.{secret}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'search-scope-conformance')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

fn search_url(base: &str, workspace: Uuid) -> String {
    format!("{base}/v1/workspaces/{workspace}/search/messages")
}

async fn error_status_message(response: reqwest::Response) -> (u16, String) {
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or_else(|_| json!({}));
    let message = body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    (status, message)
}

fn hit_channels(body: &Value) -> Vec<String> {
    body["hits"]
        .as_array()
        .expect("hits array")
        .iter()
        .map(|hit| hit["channelId"].as_str().expect("channelId").to_string())
        .collect()
}

/// Proof 1 — the scope narrows to exactly one channel, and its absence does not.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_channel_scope_returns_that_channel_and_only_that_channel() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "narrow").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.seeker.email).await;

    let workspace_wide = http
        .get(format!(
            "{}?q={NEEDLE}",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("workspace search");
    assert_eq!(workspace_wide.status(), 200);
    let workspace_body: Value = workspace_wide.json().await.expect("workspace body");
    let workspace_channels = hit_channels(&workspace_body);
    assert_eq!(
        workspace_channels.len(),
        3,
        "the default scope is still every channel the caller belongs to, and \
         still excludes the one they do not: {workspace_body}"
    );
    assert!(
        !workspace_channels.contains(&fixture.stranger.to_string()),
        "the un-joined channel's hit must never surface: {workspace_body}"
    );

    let scoped = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("channel search");
    assert_eq!(scoped.status(), 200);
    let scoped_body: Value = scoped.json().await.expect("scoped body");
    let scoped_channels = hit_channels(&scoped_body);
    assert_eq!(
        scoped_channels.len(),
        2,
        "`here` holds two of the three readable hits: {scoped_body}"
    );
    assert!(
        scoped_channels
            .iter()
            .all(|channel| channel == &fixture.here.to_string()),
        "a hit from a sibling channel means the parameter was parsed and then \
         ignored: {scoped_body}"
    );

    // The sibling scope is the mirror image — one hit, the other channel's.
    let sibling = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}",
            search_url(&base, fixture.workspace),
            fixture.elsewhere
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("sibling search");
    assert_eq!(sibling.status(), 200);
    let sibling_body: Value = sibling.json().await.expect("sibling body");
    assert_eq!(
        hit_channels(&sibling_body),
        vec![fixture.elsewhere.to_string()],
        "{sibling_body}"
    );

    // An empty `channel=` is the workspace scope, not a 400 and not an empty
    // page: a client that clears the chip by blanking the field is not asking
    // for a channel called "".
    let blank = http
        .get(format!(
            "{}?q={NEEDLE}&channel=",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("blank scope");
    assert_eq!(blank.status(), 200);
    let blank_body: Value = blank.json().await.expect("blank body");
    assert_eq!(hit_channels(&blank_body).len(), 3, "{blank_body}");
}

/// Proof 2 — an unreadable channel and an absent one answer the same 404.
///
/// The `stranger` channel *exists* and *matches the query*; the only thing the
/// caller lacks is membership. If that answered 200-with-no-hits while a random
/// UUID answered 404, the pair of responses would be a membership oracle: a
/// caller could enumerate which channel ids are real.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_channel_the_caller_may_not_read_is_the_same_404_as_one_that_is_not_there() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "probe").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.seeker.email).await;

    let unreadable = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}",
            search_url(&base, fixture.workspace),
            fixture.stranger
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("non-member scope");
    let unreadable = error_status_message(unreadable).await;
    assert_eq!(
        unreadable,
        (404, "channel not found".to_string()),
        "a real channel the caller has not joined is a 404, not an empty page"
    );

    let absent = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}",
            search_url(&base, fixture.workspace),
            Uuid::new_v4()
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("absent channel scope");
    assert_eq!(
        error_status_message(absent).await,
        unreadable,
        "the two answers must be indistinguishable — status AND message"
    );

    // A channel in another workspace is the same answer again: the tenant GUC
    // and the membership check both say no, and neither says which one it was.
    let foreign_channel =
        seed_public_channel(&su, fixture.other_workspace, fixture.outsider.id, "foreign").await;
    seed_channel_membership(
        &su,
        fixture.other_workspace,
        foreign_channel,
        fixture.outsider.id,
    )
    .await;
    seed_message(
        &su,
        fixture.other_workspace,
        foreign_channel,
        fixture.outsider.id,
        &format!("{NEEDLE} foreign"),
    )
    .await;
    let cross_tenant = http
        .get(format!(
            "{}?q={NEEDLE}&channel={foreign_channel}",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("cross-tenant scope");
    assert_eq!(
        error_status_message(cross_tenant).await,
        unreadable,
        "a channel in another workspace must not be distinguishable from one \
         that does not exist"
    );

    // A malformed id is a 400 instead, because it names no channel at all.
    let malformed = http
        .get(format!(
            "{}?q={NEEDLE}&channel=not-a-uuid",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("malformed scope");
    assert_eq!(
        error_status_message(malformed).await,
        (400, "invalid channel id".to_string())
    );
}

/// Proof 3 — the cursor is sealed to the scope that minted it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_cursor_may_not_be_replayed_under_a_different_scope() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "cursor").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.seeker.email).await;

    let scoped_page_one = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1&channel={}",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("scoped page 1");
    assert_eq!(scoped_page_one.status(), 200);
    let scoped_body: Value = scoped_page_one.json().await.expect("scoped body");
    let scoped_cursor = scoped_body["nextCursor"]
        .as_str()
        .expect("two hits in `here`, page size one: a next cursor exists")
        .to_string();

    // Its own scope pages, and stays inside the channel.
    let scoped_page_two = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1&channel={}&cursor={scoped_cursor}",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("scoped page 2");
    assert_eq!(scoped_page_two.status(), 200);
    let page_two_body: Value = scoped_page_two.json().await.expect("page 2 body");
    assert_eq!(
        hit_channels(&page_two_body),
        vec![fixture.here.to_string()],
        "page 2 must stay in the scope page 1 was taken from: {page_two_body}"
    );
    assert!(
        page_two_body.get("nextCursor").is_none(),
        "two hits, page size one: page 2 is the last: {page_two_body}"
    );

    // Dropping the scope mid-page is refused, not silently widened.
    let widened = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1&cursor={scoped_cursor}",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("widened replay");
    assert_eq!(
        error_status_message(widened).await,
        (
            400,
            "cursor was minted for a different search scope".to_string()
        ),
        "resuming a channel walk against the workspace walk would overlap or \
         skip rows, and the client would read it as a paging bug"
    );

    // So is swapping it onto another channel.
    let swapped = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1&channel={}&cursor={scoped_cursor}",
            search_url(&base, fixture.workspace),
            fixture.elsewhere
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("swapped replay");
    assert_eq!(
        error_status_message(swapped).await,
        (
            400,
            "cursor was minted for a different search scope".to_string()
        )
    );

    // And the mirror: a workspace cursor may not be narrowed mid-page either.
    let wide_page_one = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1",
            search_url(&base, fixture.workspace)
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("workspace page 1");
    let wide_body: Value = wide_page_one.json().await.expect("workspace body");
    let wide_cursor = wide_body["nextCursor"]
        .as_str()
        .expect("three readable hits, page size one")
        .to_string();
    let narrowed = http
        .get(format!(
            "{}?q={NEEDLE}&limit=1&channel={}&cursor={wide_cursor}",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("narrowed replay");
    assert_eq!(
        error_status_message(narrowed).await,
        (
            400,
            "cursor was minted for a different search scope".to_string()
        )
    );
}

/// Proof 4/5 — the guards that were already here still hold under `channel=`,
/// and the agent allow-list is unchanged.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_existing_search_guards_hold_unchanged_under_a_channel_scope() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su, "guards").await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fixture.workspace, &fixture.seeker.email).await;

    // q >= 2 is still checked, and still *before* the scope is resolved — a
    // one-character query does not become a channel probe.
    let short = http
        .get(format!(
            "{}?q=a&channel={}",
            search_url(&base, fixture.workspace),
            fixture.stranger
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("short query");
    assert_eq!(
        error_status_message(short).await,
        (400, "q must contain at least 2 characters".to_string()),
        "the cheapest refusal stays first: a sub-minimum query must not reach \
         the membership lookup at all"
    );

    // limit still clamps inside the scope.
    let clamped = http
        .get(format!(
            "{}?q={NEEDLE}&limit=9000&channel={}",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("clamped limit");
    assert_eq!(clamped.status(), 200);
    let clamped_body: Value = clamped.json().await.expect("clamped body");
    assert_eq!(hit_channels(&clamped_body).len(), 2, "{clamped_body}");

    // A garbage cursor is still 400 `invalid cursor` — the *other* cursor 400,
    // so the two failure modes stay distinguishable to a client.
    let garbage = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}&cursor=%25%25%25",
            search_url(&base, fixture.workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("garbage cursor");
    assert_eq!(
        error_status_message(garbage).await,
        (400, "invalid cursor".to_string())
    );

    // A foreign workspace path is still 403 before anything is looked up.
    let foreign = http
        .get(format!(
            "{}?q={NEEDLE}&channel={}",
            search_url(&base, fixture.other_workspace),
            fixture.here
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("foreign workspace");
    assert_eq!(
        error_status_message(foreign).await,
        (403, "workspace scope mismatch".to_string())
    );

    // Search is absent from `required_agent_scope`, in both scopes. #1931 adds a
    // query parameter to a human route; it does not open the route to agents.
    let bearer = agent_bearer(&su, fixture.workspace, fixture.agent).await;
    for query in [
        format!("q={NEEDLE}"),
        format!("q={NEEDLE}&channel={}", fixture.here),
    ] {
        let agent_attempt = http
            .get(format!("{}?{query}", search_url(&base, fixture.workspace)))
            .bearer_auth(&bearer)
            .send()
            .await
            .expect("agent search");
        assert_eq!(
            agent_attempt.status().as_u16(),
            403,
            "no agent credential reaches search, with or without a channel scope"
        );
    }
}

async fn seed_msg_at(su: &PgPool, ws: Uuid, ch: Uuid, author: Uuid, body: &str, ms: i64) {
    let ts = DateTime::<Utc>::from_timestamp_millis(ms).expect("ts");
    sqlx::query(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $3 RETURNING last_seq) \
         INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, created_at) \
         SELECT $1, $2, $3, s.last_seq, 0, 0, $4, 'text', $5, $6 FROM s",
    )
    .bind(Uuid::new_v4()).bind(ws).bind(ch).bind(author).bind(body).bind(ts)
    .execute(su).await.expect("seed timed message");
}

/// #7700: author/from/to filters, [from, to) bounds, 4-case totalCount across pages,
/// workspace-wide omission, unreadable-channel 0-leak (HTTP + domain), no author oracle, cursor seal.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn filters_total_count_and_visibility_contract_7700() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let fx = seed(&su, "f7700").await;
    let tag = &Uuid::new_v4().simple().to_string()[..8];
    let peer = seed_human(&su, fx.workspace, &format!("pr-{tag}")).await;
    let hidden = seed_human(&su, fx.workspace, &format!("sa-{tag}")).await;
    seed_channel_membership(&su, fx.workspace, fx.here, peer.id).await;

    let (priv_ch, left_dm) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
         VALUES ($1,$3,'private',$4,'',NULL,$5), ($2,$3,'dm',NULL,'',$6,$5)",
    )
    .bind(priv_ch)
    .bind(left_dm)
    .bind(fx.workspace)
    .bind(format!("pv-{tag}"))
    .bind(hidden.id)
    .bind(format!("ldm-{left_dm}"))
    .execute(&su)
    .await
    .expect("seed private and dm");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id,workspace_id,last_seq) VALUES ($1,$3,0),($2,$3,0)",
    )
    .bind(priv_ch)
    .bind(left_dm)
    .bind(fx.workspace)
    .execute(&su)
    .await
    .expect("seqs");
    for (ch, m) in [
        (priv_ch, hidden.id),
        (left_dm, hidden.id),
        (left_dm, fx.seeker.id),
    ] {
        seed_channel_membership(&su, fx.workspace, ch, m).await;
    }
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(left_dm)
        .bind(fx.seeker.id)
        .execute(&su)
        .await
        .expect("leave dm");

    let (n, from, mid, to) = (
        "f7700needle",
        1_760_000_000_000_i64,
        1_760_000_010_000_i64,
        1_760_000_020_000_i64,
    );
    for (a, t, k) in [
        (fx.seeker.id, from - 1, "pre"),
        (fx.seeker.id, from, "at-from"),
        (peer.id, mid, "mid"),
        (fx.seeker.id, mid + 1_000, "mid2"),
        (peer.id, to, "at-to"),
    ] {
        seed_msg_at(&su, fx.workspace, fx.here, a, &format!("{n} {k}"), t).await;
    }
    for ch in [fx.elsewhere, fx.stranger, priv_ch, left_dm] {
        seed_msg_at(&su, fx.workspace, ch, hidden.id, &format!("{n} out"), mid).await;
    }

    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let tok = login(&http, &base, fx.workspace, &fx.seeker.email).await;
    let url = search_url(&base, fx.workspace);
    let fetch = |qs: String| {
        let (http, u, tok) = (http.clone(), format!("{url}?{qs}"), tok.clone());
        async move { http.get(u).bearer_auth(tok).send().await.expect("search") }
    };
    let get_json = |qs: String| {
        let fut = fetch(qs);
        async move {
            let r = fut.await;
            assert_eq!(r.status(), 200);
            r.json::<Value>().await.unwrap()
        }
    };

    assert!(get_json(format!("q={n}")).await.get("totalCount").is_none());

    let (ch, sk) = (fx.here, fx.seeker.id);
    let all = get_json(format!("q={n}&channel={ch}&limit=2")).await;
    let cur = all["nextCursor"].as_str().expect("p2 cursor");
    let p2 = get_json(format!("q={n}&channel={ch}&limit=2&cursor={cur}")).await;
    assert_eq!(
        (all["totalCount"].as_i64(), p2["totalCount"].as_i64()),
        (Some(5), Some(5))
    );

    let by_a = get_json(format!("q={n}&channel={ch}&author={sk}")).await;
    assert_eq!(
        (
            by_a["totalCount"].as_i64(),
            by_a["hits"].as_array().unwrap().len()
        ),
        (Some(3), 3)
    );
    assert!(by_a["hits"]
        .as_array()
        .unwrap()
        .iter()
        .all(|h| h["authorMemberId"] == sk.to_string()));

    let by_t = get_json(format!("q={n}&channel={ch}&from={from}&to={to}")).await;
    let ts: Vec<i64> = by_t["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["createdAtMs"].as_i64().unwrap())
        .collect();
    assert_eq!(
        (by_t["totalCount"].as_i64(), ts),
        (Some(3), vec![mid + 1_000, mid, from])
    );

    let bqs = format!("q={n}&channel={ch}&author={sk}&from={from}&to={to}&limit=1");
    let (b1, fcur);
    b1 = get_json(bqs.clone()).await;
    fcur = b1["nextCursor"]
        .as_str()
        .expect("filtered cursor")
        .to_string();
    let b2 = get_json(format!("{bqs}&cursor={fcur}")).await;
    assert_eq!(
        (
            b1["totalCount"].as_i64(),
            b2["totalCount"].as_i64(),
            b2.get("nextCursor").is_none()
        ),
        (Some(2), Some(2), true)
    );

    for bad in [
        format!(
            "q={n}&channel={ch}&author={}&from={from}&to={to}&cursor={fcur}",
            peer.id
        ),
        format!(
            "q={n}&channel={ch}&author={sk}&from={}&to={to}&cursor={fcur}",
            from + 1
        ),
        format!(
            "q={n}&channel={ch}&author={sk}&from={from}&to={}&cursor={fcur}",
            to + 1
        ),
        format!("q={n}&channel={ch}&cursor={fcur}"),
    ] {
        assert_eq!(error_status_message(fetch(bad).await).await.0, 400);
    }

    let ghost = get_json(format!("q={n}&channel={ch}&author={}", hidden.id)).await;
    let absent = get_json(format!("q={n}&channel={ch}&author={}", Uuid::new_v4())).await;
    assert_eq!(ghost, json!({"hits": [], "totalCount": 0}));
    assert_eq!(ghost, absent);

    for unreadable in [fx.stranger, priv_ch, left_dm] {
        let p = with_tenant_tx(&app, fx.workspace, move |c| {
            Box::pin(async move {
                search_messages_within(
                    c,
                    fx.workspace,
                    sk,
                    SearchScope::Channel(unreadable),
                    ChannelRestriction::Unrestricted,
                    SearchFilters::default(),
                    n,
                    None,
                    20,
                )
                .await
            })
        })
        .await
        .expect("domain search");
        assert_eq!((p.hits.len(), p.total_count), (0, Some(0)));
    }
}
