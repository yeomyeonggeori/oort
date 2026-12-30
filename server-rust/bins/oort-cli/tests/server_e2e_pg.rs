//! `oort` against the **real server** on a **real PostgreSQL** (`momo_app`, NOBYPASSRLS): the
//! flows a person runs, start to finish, with the rows read back as the superuser.
//!
//! `#[ignore]` — needs a pgvector/pg18 superuser URL; run on an isolated database and one thread:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p oort-cli --test server_e2e_pg -- --ignored --test-threads=1
//! ```
//!
//! The server is bound **before** its state is built, so its OAuth issuer is the address the CLI
//! really dials (`http://127.0.0.1:<port>`): the CLI compares the metadata's issuer and the
//! callback's `iss` with the server it was told to use, byte for byte.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `a_card_token_logs_in_and_every_command_runs_against_the_real_routes` | login (stdin) → whoami → channels → post → read → inbox → logout, each over the closed table L1–L7; a retry with one `--client-msg-id` lands once; `sent_via='dev'`; the revoked card is a 401 | the CLI calls a route off the table, a field is dropped, the mark is lost |
//! | `the_stdio_bridge_works_against_the_real_door` | initialize/tools/list/tools/call over the real `/v1/mcp/me` in both eras, a send marked `dev`, the door's -32601 passed through | the era negotiation or a header is wrong for the real door |
//! | `a_browser_approval_logs_in_and_the_session_rotates_and_survives_nothing_it_should_not` | the whole loop: authorize → consent (password) → loopback callback → exchange; 「읽기만」 cannot post (exit 4); a full-scope login can; an expired access rotates on first use; the spent refresh ends the lineage and the CLI asks to log in again | PKCE/state/iss/redirect wiring, scopes, the rotation or the reuse handling is wrong |
//! | `an_attached_folder_works_on_its_own_project_and_its_connection_ends_with_it` | ADR-0216 증보 D31 ~ D35 on real rows: two folders on two projects each list their own work, the handshake of both eras names the folder in the specification's shape, a project's card is refused outside its folder, a browser approval attaches too and its rotation keeps the marks, detaching revokes the row in `token`, and a card the server already ended is told apart from an answer that is not its own | what L1 answers is read wrongly, the ended card's 401 is worded otherwise, a refused approval leaves its session open |
//! | `an_attached_connection_is_seen_replaced_and_ended_on_real_rows` | ADR-0216 증보 D36 · D37 on real rows: the app tells the person which attached connection holds an item by the very number `oort attached` shows; attaching again revokes the old card and the work comes along only when it is taken over; a card ended in the app is over here too, for a command and for an `oort mcp` that is open; being out of the project closes nothing for good; a project's approval without `--here` leaves no session open; the one login done again ends the lineage before it | the door words its 401 otherwise, a refresh refused outside the project is taken for the end, a refused or replaced session stays open |
//! | `a_callback_that_is_not_ours_ends_the_login_before_anything_is_exchanged` | a wrong `state`, a wrong `iss` and a denied consent each end the login with the right code and open no session | `state`/`iss` are not compared, or a denial is taken for an approval |

#[path = "../../momo-server/tests/common/apps_pg.rs"]
mod apps_pg;
mod common;

use std::io::{BufRead, BufReader, Write};
use std::net::SocketAddr;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use apps_pg::{
    ensure_schema_and_roles, momo_app_pool, seed_channel, seed_human, seed_workspace,
    superuser_pool, TEST_JWT_SECRET,
};
use common::{assert_no_leak, code, json_of, leak_needles, stderr, stdout, Home};
use momo_auth::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_FIXED_POLICY, DEV_SCOPES};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, AgentPortOauthConfig,
    CohostedAgentConfig, SettingsConfig,
};
use momo_server::{build_app, AppState};
use oort_cli::login::REQUESTED_SCOPES;
use oort_cli::store::{Backend, Store};
use reqwest::{redirect::Policy, Client, Url};
use serde_json::{json, Value};
use uuid::Uuid;

const PASSWORD: &str = "dalmuri-fixture-password-1";
const CONSENT_URL: &str = "https://app.oort.conformance.test/oauth/cli";
const LEGACY: &str = "2025-11-25";
const MODERN: &str = "2026-07-28";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

// ---------------------------------------------------------------------------
// the world
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    origin: String,
    ws: Uuid,
    /// 이도현 — the person who runs `oort` (an owner, so the default switch admits her).
    person: Uuid,
    jwt: String,
    /// 박서연 — writes what the CLI reads.
    peer: Uuid,
    peer_jwt: String,
    general: Uuid,
    http: Client,
}

/// Bind first, then build the state around the address that was bound.
async fn start_server(app: PgPool, projects: bool) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind the server");
    let address: SocketAddr = listener.local_addr().expect("address");
    let origin = format!("http://{address}");
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig::default())
    .with_cohosted(
        CohostedAgentConfig::default(),
        Arc::new(momo_provider_probe::GuardedProviderProbe::new(
            momo_settings::EgressPolicy::default(),
            Duration::from_secs(5),
        )),
    )
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "oort-cli-e2e-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        oauth: AgentPortOauthConfig::for_tests_dev_login(&origin, CONSENT_URL),
    })
    .with_projects_enabled(projects);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            build_app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    origin
}

impl World {
    async fn boot() -> World {
        World::boot_with(false).await
    }

    async fn boot_with(projects: bool) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let ws = seed_workspace(&su).await;
        let origin = start_server(app.clone(), projects).await;
        let (person, jwt) = seed_human(&su, ws, "owner", "dohyeon").await;
        // The consent routes ask for a live *access* session, as a real sign-in records.
        sqlx::query(
            "UPDATE token SET label = 'access' \
              WHERE workspace_id = $1 AND actor_member_id = $2 AND kind = 'session'",
        )
        .bind(ws)
        .bind(person)
        .execute(&su)
        .await
        .expect("record the session as an access row");
        sqlx::query(
            "UPDATE human SET password_hash = momo_password_hash($1) \
              WHERE workspace_id = $2 AND member_id = $3",
        )
        .bind(PASSWORD)
        .bind(ws)
        .bind(person)
        .execute(&su)
        .await
        .expect("set the password");
        let (peer, peer_jwt) = seed_human(&su, ws, "member", "seoyeon").await;
        let general = seed_channel(&su, ws, "public", &[person, peer]).await;
        sqlx::query("UPDATE channel SET name = 'general' WHERE id = $1")
            .bind(general)
            .execute(&su)
            .await
            .expect("name the channel");
        World {
            su,
            app,
            origin,
            ws,
            person,
            jwt,
            peer,
            peer_jwt,
            general,
            http: Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("client"),
        }
    }

    /// A developer card issued through the domain function the route uses.
    async fn card_for(&self, member: Uuid, scopes: &[&str], ch: Option<Vec<Uuid>>) -> String {
        let ws = self.ws;
        let card = NewDevCard {
            label: "달무리 시험 CLI".to_string(),
            tool: DevTool::Cli,
            scopes: scopes.iter().map(|scope| (*scope).to_string()).collect(),
            channel_ids: ch,
            expires_in_days: 30,
        };
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("the card transaction")
        .expect("member may hold a card")
        .secret
    }

    async fn card_with(&self, scopes: &[&str], ch: Option<Vec<Uuid>>) -> String {
        self.card_for(self.person, scopes, ch).await
    }

    /// A developer card with every scope, issued through the domain function the route uses.
    async fn card(&self) -> String {
        self.card_with(&DEV_SCOPES, None).await
    }

    async fn seed_work_item_as(&self, jwt: &str, ch: Uuid, title: &str) -> i64 {
        let url = format!("{}/v1/workspaces/{}/work-items", self.origin, self.ws);
        let body = json!({"title": title, "homeChannelId": ch});
        let req = self.http.post(url).bearer_auth(jwt).json(&body);
        let r = req.send().await.expect("seed");
        assert_eq!(r.status().as_u16(), 201);
        let v: Value = r.json().await.expect("json");
        v["workItem"]["number"].as_i64().expect("num")
    }

    async fn seed_work_item(&self, ch: Uuid, title: &str) -> i64 {
        self.seed_work_item_as(&self.jwt, ch, title).await
    }

    /// A message written by the peer (with a mention of the person, so the inbox has a row).
    async fn peer_says(&self, body: &str) {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
        )
        .bind(self.general)
        .fetch_one(&self.su)
        .await
        .expect("bump channel_seq");
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
                                  author_member_id, type, body, props, created_at) \
             VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6, $7, now())",
        )
        .bind(Uuid::new_v4())
        .bind(self.ws)
        .bind(self.general)
        .bind(seq)
        .bind(self.peer)
        .bind(body)
        .bind(json!({"mention_member_ids": [self.person.to_string()]}))
        .execute(&self.su)
        .await
        .expect("seed a message");
    }

    async fn rows(&self, sql: &str) -> i64 {
        sqlx::query_scalar::<_, i64>(sql)
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .expect("count")
    }

    async fn messages_with(&self, body: &str) -> Vec<(Option<String>, Uuid)> {
        sqlx::query_as::<_, (Option<String>, Uuid)>(
            "SELECT sent_via::text, author_member_id FROM message \
              WHERE workspace_id = $1 AND body = $2 ORDER BY seq",
        )
        .bind(self.ws)
        .bind(body)
        .fetch_all(&self.su)
        .await
        .expect("messages")
    }

    async fn work_stats(&self) -> (i64, i64) {
        let q1 = "SELECT count(*) FROM work_item WHERE workspace_id = $1";
        let q2 = "SELECT last_number FROM work_item_counter WHERE workspace_id = $1";
        (self.rows(q1).await, self.rows(q2).await)
    }

    async fn wc(
        &self,
        h: &Arc<Home>,
        tok: &str,
        ch: &str,
        t: &str,
        k: Option<&str>,
    ) -> std::process::Output {
        let mut a = vec!["work", "create", ch, t, "--json"];
        if let Some(id) = k {
            a.extend(["--client-request-id", id]);
        }
        oort_tok(h, tok, &self.origin, &a).await
    }

    fn dev_path(&self, tail: &str) -> String {
        format!("{}/v1/workspaces/{}/dev-access{tail}", self.origin, self.ws)
    }
}

async fn oort(home: &Arc<Home>, args: &[&str], stdin: Option<&str>) -> std::process::Output {
    let home = home.clone();
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
    let stdin = stdin.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        match stdin {
            Some(text) => home.run_with_stdin(&refs, &text),
            None => home.run(&refs),
        }
    })
    .await
    .expect("join")
}

async fn oort_tok(h: &Arc<Home>, tok: &str, orig: &str, a: &[&str]) -> std::process::Output {
    let (h, tok) = (h.clone(), tok.to_string());
    let mut full: Vec<String> = a.iter().map(|s| (*s).into()).collect();
    full.extend(["--server".into(), orig.into()]);
    tokio::task::spawn_blocking(move || {
        h.command()
            .env("OORT_TOKEN", tok)
            .args(&full)
            .output()
            .unwrap()
    })
    .await
    .unwrap()
}

/// The error document: the last line of standard error (earlier lines are the CLI talking to the
/// person — the approval address among them).
fn error_doc(output: &std::process::Output) -> Value {
    let text = stderr(output);
    let last = text.lines().last().unwrap_or("");
    json_of(last)
}

fn ok_json(label: &str, output: &std::process::Output) -> Value {
    assert_eq!(code(output), 0, "{label}: {}", stderr(output));
    json_of(&stdout(output))
}

// ---------------------------------------------------------------------------
// the card path
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn a_card_token_logs_in_and_every_command_runs_against_the_real_routes() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    w.peer_says("서연의 첫 글").await;
    let card = w.card().await;
    let home = Arc::new(Home::new());
    let origin = w.origin.clone();

    let login = ok_json(
        "login",
        &oort(
            &home,
            &[
                "login",
                "--with-token",
                "--storage",
                "file",
                "--server",
                &origin,
                "--json",
            ],
            Some(&format!("{card}\n")),
        )
        .await,
    );
    assert_eq!(login["schema"], "oort.cli.login.v1");
    assert_eq!(login["workspaceId"], w.ws.to_string());
    assert_eq!(login["method"], "token");

    let who = ok_json("whoami", &oort(&home, &["whoami", "--json"], None).await);
    assert_eq!(who["credential"]["kind"], "card");
    assert_eq!(who["memberId"], w.person.to_string());
    assert_eq!(who["channelRestricted"], false);
    assert_eq!(who["scopes"], json!(DEV_SCOPES));
    assert_eq!(
        (who["source"].as_str(), who["storage"].as_str()),
        (Some("stored"), Some("file"))
    );

    let channels = ok_json(
        "channels",
        &oort(&home, &["channels", "--json"], None).await,
    );
    let listed: Vec<&str> = channels["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .filter_map(|channel| channel["id"].as_str())
        .collect();
    assert!(
        listed.contains(&w.general.to_string().as_str()),
        "{channels}"
    );

    // post by name; the same --client-msg-id again lands once
    let id = "12345678-1234-4234-8234-123456789abc";
    for _ in 0..2 {
        let posted = ok_json(
            "post",
            &oort(
                &home,
                &[
                    "post",
                    "#general",
                    "CLI에서 보낸 글",
                    "--client-msg-id",
                    id,
                    "--json",
                ],
                None,
            )
            .await,
        );
        assert_eq!(posted["message"]["body"], "CLI에서 보낸 글");
        assert_eq!(posted["message"]["sentVia"], "dev");
    }
    let rows = w.messages_with("CLI에서 보낸 글").await;
    assert_eq!(
        rows.len(),
        1,
        "a retry with one client-msg-id is one message"
    );
    assert_eq!(
        rows[0].0.as_deref(),
        Some("dev"),
        "the mark comes from the credential"
    );
    assert_eq!(rows[0].1, w.person, "sent as the person, not as an agent");

    // a thread reply by stdin text
    let root = ok_json(
        "read",
        &oort(&home, &["read", "#general", "--json"], None).await,
    );
    let messages = root["messages"].as_array().expect("messages");
    assert!(messages.len() >= 2, "{root}");
    let seqs: Vec<i64> = messages.iter().filter_map(|m| m["seq"].as_i64()).collect();
    assert!(
        seqs.windows(2).all(|pair| pair[0] < pair[1]),
        "oldest first: {seqs:?}"
    );
    let first_id = messages[0]["id"].as_str().expect("id").to_string();
    let reply = ok_json(
        "thread post",
        &oort(
            &home,
            &["post", "#general", "-", "--thread", &first_id, "--json"],
            Some("스레드 답글\n"),
        )
        .await,
    );
    assert_eq!(reply["message"]["rootId"], first_id);
    let thread = ok_json(
        "thread read",
        &oort(
            &home,
            &[
                "read",
                &w.general.to_string(),
                "--thread",
                &first_id,
                "--json",
            ],
            None,
        )
        .await,
    );
    assert_eq!(thread["messages"][0]["body"], "스레드 답글");

    let inbox = ok_json("inbox", &oort(&home, &["inbox", "--json"], None).await);
    assert_eq!(inbox["schema"], "oort.cli.inbox.v1");
    assert!(
        inbox["items"].is_array() && inbox["unreadCount"].is_number(),
        "{inbox}"
    );
    let inbox_item_id = inbox["items"][0]["id"]
        .as_str()
        .expect("peer mention created an inbox item")
        .to_string();

    // search (L9)
    let searched = ok_json(
        "search",
        &oort(
            &home,
            &["search", "서연의", "--channel", "#general", "--json"],
            None,
        )
        .await,
    );
    assert_eq!(searched["schema"], "oort.cli.search.v1");
    assert!(
        searched["hits"]
            .as_array()
            .expect("hits")
            .iter()
            .any(|hit| hit["messageId"] == first_id),
        "{searched}"
    );

    // react add (L10) and remove (L11)
    let added = ok_json(
        "react add",
        &oort(&home, &["react", &first_id, "👍", "--json"], None).await,
    );
    assert_eq!(added["schema"], "oort.cli.react.v1");
    assert_eq!(added["action"], "added");
    assert_eq!(added["emoji"], "👍");
    let removed = ok_json(
        "react remove",
        &oort(
            &home,
            &["react", &first_id, "👍", "--remove", "--json"],
            None,
        )
        .await,
    );
    assert_eq!(removed["schema"], "oort.cli.react.v1");
    assert_eq!(removed["action"], "removed");
    assert_eq!(removed["emoji"], "👍");

    // dm open (L12): first creates, second finds the same room
    let peer_str = w.peer.to_string();
    let dm_first = ok_json(
        "dm open (create)",
        &oort(&home, &["dm", "open", &peer_str, "--json"], None).await,
    );
    assert_eq!(dm_first["schema"], "oort.cli.dm.open.v1");
    assert_eq!(dm_first["created"], true);
    assert_eq!(dm_first["channel"]["kind"], "dm");
    let dm_second = ok_json(
        "dm open (existing)",
        &oort(&home, &["dm", "open", &peer_str, "--json"], None).await,
    );
    assert_eq!(dm_second["created"], false);
    assert_eq!(dm_second["channel"]["id"], dm_first["channel"]["id"]);

    // members (L19): narrowed roster only
    let roster = ok_json(
        "members",
        &oort(&home, &["members", "--kind", "human", "--json"], None).await,
    );
    assert_eq!(roster["schema"], "oort.cli.members.v1");
    let listed_members = roster["members"].as_array().expect("members");
    let member_ids: Vec<&str> = listed_members
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert!(
        member_ids.contains(&w.person.to_string().as_str())
            && member_ids.contains(&peer_str.as_str()),
        "{roster}"
    );
    for row in listed_members {
        assert!(row.get("email").is_none() && row.get("channelIds").is_none());
    }

    // mark-read inbox item (L14) and channel (L13)
    let inbox_read = ok_json(
        "mark-read inbox",
        &oort(
            &home,
            &["mark-read", "--inbox", &inbox_item_id, "--json"],
            None,
        )
        .await,
    );
    assert_eq!(inbox_read["schema"], "oort.cli.mark-read.v1");
    assert_eq!(inbox_read["target"], "inbox");
    assert_eq!(inbox_read["itemId"], inbox_item_id);
    assert!(inbox_read["readAt"].is_string(), "{inbox_read}");
    assert_eq!(inbox_read["unreadCount"], 0);

    let latest_seq = reply["message"]["seq"].as_i64().expect("reply seq");
    let latest_seq_str = latest_seq.to_string();
    let ch_read = ok_json(
        "mark-read channel",
        &oort(
            &home,
            &["mark-read", "#general", "--seq", &latest_seq_str, "--json"],
            None,
        )
        .await,
    );
    assert_eq!(ch_read["schema"], "oort.cli.mark-read.v1");
    assert_eq!(ch_read["target"], "channel");
    assert_eq!(ch_read["channelId"], w.general.to_string());
    assert_eq!(ch_read["lastReadSeq"], latest_seq);
    assert_eq!(ch_read["unreadCount"], 0);

    // work list (L15): pagination, limit/cursor errors, and channel restriction
    let other_ch = seed_channel(&w.su, w.ws, "public", &[w.person, w.peer]).await;
    let n1 = w.seed_work_item(w.general, "일반 업무 1").await;
    let n2 = w.seed_work_item(other_ch, "다른 채널 업무").await;
    let n3 = w.seed_work_item(w.general, "일반 업무 2").await;
    let nums = |v: &Value| -> Vec<i64> {
        let a = v["workItems"].as_array().unwrap();
        a.iter().filter_map(|i| i["number"].as_i64()).collect()
    };
    let a1 = ["work", "list", "--limit", "1", "--json"];
    let p1 = ok_json("work p1", &oort(&home, &a1, None).await);
    assert_eq!(p1["schema"], "oort.cli.work.list.v1");
    assert_eq!(p1["counts"]["open"], 3);
    assert_eq!(nums(&p1), [n3]);
    let cur = p1["nextCursor"].as_str().expect("nextCursor");
    let a2 = ["work", "list", "--limit", "100", "--cursor", cur, "--json"];
    let p2 = ok_json("work p2", &oort(&home, &a2, None).await);
    assert_eq!(nums(&p2), [n2, n1]);
    assert!(p2.get("nextCursor").is_none());
    for lim in ["0", "101"] {
        let al = ["work", "list", "--limit", lim, "--json"];
        assert_eq!(code(&oort(&home, &al, None).await), 2);
    }
    let bad = oort(&home, &["work", "list", "--cursor", "bad", "--json"], None).await;
    assert_eq!(code(&bad), 1);
    assert_eq!(json_of(&stderr(&bad))["status"], 400);
    let wr = ["dev:identity", "dev:work:read"];
    let scoped = w.card_with(&wr, Some(vec![w.general])).await;
    let list_a = ["work", "list", "--limit", "100", "--json"];
    let sc_out = oort_tok(&home, &scoped, &origin, &list_a).await;
    let sc_doc = ok_json("work scoped", &sc_out);
    assert!(!stdout(&sc_out).contains(&scoped));
    let other_s = other_ch.to_string();
    let sc_items = sc_doc["workItems"].as_array().unwrap();
    assert!(!sc_items.iter().any(|i| i["homeChannelId"] == other_s));
    assert_eq!(sc_doc["counts"]["open"], 2);
    assert_eq!(nums(&sc_doc), [n3, n1]);

    // work get (L16): allowed item twice, 404 parity (out-of-scope / private / archived / missing),
    // guest role ceiling, and 0-byte stdout after revocation
    let (n1_s, n2_s) = (n1.to_string(), n2.to_string());
    let is_404 = |o: &std::process::Output, want: &Value| {
        assert_eq!(code(o), 5);
        assert!(stdout(o).is_empty() && &json_of(&stderr(o)) == want);
    };
    let g_a = ["work", "get", &n1_s, "--json"];
    let g1 = ok_json("work get 1", &oort_tok(&home, &scoped, &origin, &g_a).await);
    let g2 = ok_json("work get 2", &oort_tok(&home, &scoped, &origin, &g_a).await);
    assert_eq!(g1["schema"], "oort.cli.work.get.v1");
    assert_eq!(g1["workItem"]["number"], n1);
    assert_eq!(g1["workItem"]["homeChannelId"], w.general.to_string());
    assert_eq!(g1, g2);
    let miss_a = ["work", "get", "999999", "--json"];
    let missing_sc = oort_tok(&home, &scoped, &origin, &miss_a).await;
    let e_miss = json_of(&stderr(&missing_sc));
    assert_eq!(e_miss["status"], 404);
    is_404(&missing_sc, &e_miss);
    let out_a = ["work", "get", &n2_s, "--json"];
    is_404(&oort_tok(&home, &scoped, &origin, &out_a).await, &e_miss);

    let hidden = seed_channel(&w.su, w.ws, "private", &[w.peer]).await;
    let n_hid = w.seed_work_item_as(&w.peer_jwt, hidden, "비공개").await;
    let miss_un = oort(&home, &miss_a, None).await;
    let e_un = json_of(&stderr(&miss_un));
    is_404(&miss_un, &e_un);
    let hid_a = ["work", "get", &n_hid.to_string(), "--json"];
    is_404(&oort(&home, &hid_a, None).await, &e_un);

    let arch_ch = seed_channel(&w.su, w.ws, "public", &[w.person]).await;
    let n_arch = w.seed_work_item(arch_ch, "보관").await;
    let q = "UPDATE channel SET archived_at = now() WHERE id = $1";
    sqlx::query(q).bind(arch_ch).execute(&w.su).await.unwrap();
    let arch_a = ["work", "get", &n_arch.to_string(), "--json"];
    is_404(&oort(&home, &arch_a, None).await, &e_un);

    let (gm, _) = seed_human(&w.su, w.ws, "member", "sonnim").await;
    let q = "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)";
    let stmt = sqlx::query(q).bind(w.ws).bind(w.general).bind(gm);
    stmt.execute(&w.su).await.unwrap();
    let gs = [
        "dev:identity",
        "dev:channels:read",
        "dev:work:read",
        "dev:work:write",
    ];
    let (g_card, gen_s) = (w.card_for(gm, &gs, None).await, w.general.to_string());
    ok_json("member ok", &oort_tok(&home, &g_card, &origin, &g_a).await);
    let gm_k = Some("req-gm-1");
    ok_json(
        "gm c",
        &w.wc(&home, &g_card, &gen_s, "멤버생성", gm_k).await,
    );
    let q = "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id=$1 AND member_id=$2";
    let stmt = sqlx::query(q).bind(w.ws).bind(gm);
    stmt.execute(&w.su).await.unwrap();
    let g_ch = oort_tok(&home, &g_card, &origin, &["channels", "--json"]).await;
    ok_json("guest ch ok", &g_ch);
    let gd = oort_tok(&home, &g_card, &origin, &g_a).await;
    assert_eq!(code(&gd), 4);
    assert!(stdout(&gd).is_empty() && json_of(&stderr(&gd))["code"] == "dev_scope_denied");
    let before_g = w.work_stats().await;
    for (t, k) in [("멤버생성", "req-gm-1"), ("게스트", "req-gm-2")] {
        let o = w.wc(&home, &g_card, &gen_s, t, Some(k)).await;
        let e = json_of(&stderr(&o));
        assert!(code(&o) == 4 && e["status"] == 403 && e["code"] == "dev_scope_denied");
        assert!(stdout(&o).is_empty() && !stderr(&o).contains("멤버생성"));
        assert_no_leak("guest create", &stderr(&o), &leak_needles(&g_card));
    }
    let ro_c = w.wc(&home, &scoped, &gen_s, "읽기거절", None).await;
    let ro_e = json_of(&stderr(&ro_c));
    assert!(code(&ro_c) == 4 && stdout(&ro_c).is_empty() && ro_e["code"] == "dev_scope_denied");
    assert_no_leak("ro create", &stderr(&ro_c), &leak_needles(&scoped));
    assert_eq!(w.work_stats().await, before_g);

    let del = w.http.delete(w.dev_path("/self")).bearer_auth(&scoped);
    assert_eq!(del.send().await.unwrap().status().as_u16(), 200);
    for a in [&g_a[..], &g_a[..3]] {
        let ro = oort_tok(&home, &scoped, &origin, a).await;
        assert_eq!(code(&ro), 3, "{a:?}: {}", stderr(&ro));
        assert!(stdout(&ro).is_empty(), "{a:?}");
    }

    // work create (L17): title 0/1/200/201, concurrent idempotency + 409, 404 parity, revocation
    let ws3 = ["dev:identity", "dev:work:read", "dev:work:write"];
    let w_sc = w.card_with(&ws3, Some(vec![w.general])).await;
    let (wn, me_s) = (leak_needles(&w_sc), w.person.to_string());
    for bad in ["", &"가".repeat(201)] {
        let o = w.wc(&home, &w_sc, &gen_s, bad, None).await;
        assert!(code(&o) == 2 && stdout(&o).is_empty());
        assert_no_leak("bad title", &stderr(&o), &wn);
    }
    assert_eq!(w.work_stats().await, before_g);
    for ok_t in ["가", &"나".repeat(200)] {
        let o = w.wc(&home, &w_sc, &gen_s, ok_t, None).await;
        let d = ok_json("create bound", &o);
        let wi = &d["workItem"];
        assert!(d["schema"] == "oort.cli.work.create.v1" && wi["title"] == ok_t);
        assert!(wi["createdVia"] == "dev" && wi["assigneeMemberId"] == me_s);
        assert_eq!(wi["requestedByMemberId"], me_s);
        assert_no_leak("create ok", &stdout(&o), &wn);
    }
    let ((bc, bn), k1) = (w.work_stats().await, Some("req-conc-1"));
    let f1 = w.wc(&home, &w_sc, &gen_s, "동시 업무", k1);
    let f2 = w.wc(&home, &w_sc, &gen_s, "동시 업무", k1);
    let (r1, r2) = tokio::join!(f1, f2);
    let (d1, d2) = (ok_json("conc 1", &r1), ok_json("conc 2", &r2));
    let cid = d1["workItem"]["id"].as_str().expect("id");
    assert!(d2["workItem"]["id"] == cid && d1["workItem"]["number"] == d2["workItem"]["number"]);
    assert_eq!(w.work_stats().await, (bc + 1, bn + 1));
    let c409 = w.wc(&home, &w_sc, &gen_s, "다른 업무", k1).await;
    let e409 = json_of(&stderr(&c409));
    assert!(code(&c409) == 1 && stdout(&c409).is_empty() && e409["status"] == 409);
    assert_no_leak("create 409", &stderr(&c409), &wn);

    // work start · report · link (L20): the three commands say what REST says to the same card, a
    // card without the scope is exit 4, and a retry leaves one line
    let rs = ["dev:identity", "dev:work:read", "dev:work:report"];
    let r_sc = w.card_with(&rs, Some(vec![w.general])).await;
    let pr = "https://github.com/acme/app/pull/7";
    let mut last = Value::Null;
    for args in [
        vec!["work", "start", &n1_s, "--json"],
        vec!["work", "report", &n1_s, "시험 통과", "--json"],
        vec!["work", "link", &n1_s, pr, "--json"],
    ] {
        let denied = oort_tok(&home, &w_sc, &origin, &args).await;
        assert_eq!(code(&denied), 4, "{args:?}: {}", stderr(&denied));
        let key = Uuid::new_v4().to_string();
        let keyed = [&args[..], &["--client-request-id", &key]].concat();
        let sent = ok_json("report", &oort_tok(&home, &r_sc, &origin, &keyed).await);
        let again = ok_json("retry", &oort_tok(&home, &r_sc, &origin, &keyed).await);
        assert_eq!(sent, again);
        assert_eq!(sent["workItem"]["openStatus"], "in_progress");
        last = sent["workItem"].clone();
    }
    let g_doc = ok_json("get", &oort_tok(&home, &r_sc, &origin, &g_a).await);
    assert_eq!(g_doc["workItem"], last);
    assert_eq!(last["toolReport"]["text"], "시험 통과");
    let q = "SELECT count(*) FROM work_item_tool_report WHERE workspace_id = $1";
    let lines: i64 = sqlx::query_scalar(q)
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(lines, 3);
    let far = ["work", "start", &n2_s, "--json"];
    assert_eq!(code(&oort_tok(&home, &r_sc, &origin, &far).await), 5);

    let m_ch = Uuid::new_v4().to_string();
    let m404 = w.wc(&home, &w_sc, &m_ch, "없", None).await;
    let e_ch = json_of(&stderr(&m404));
    assert_eq!(e_ch["status"], 404);
    is_404(&m404, &e_ch);
    is_404(&w.wc(&home, &w_sc, &other_s, "한정", None).await, &e_ch);
    for ch in [arch_ch.to_string(), hidden.to_string()] {
        let a = ["work", "create", &ch, "닫힘", "--json"];
        is_404(&oort(&home, &a, None).await, &e_ch);
    }

    let del_w = w.http.delete(w.dev_path("/self")).bearer_auth(&w_sc);
    assert_eq!(del_w.send().await.unwrap().status().as_u16(), 200);
    let mut rev_t = vec!["work", "create", &gen_s, "동시 업무"];
    rev_t.extend(["--client-request-id", "req-conc-1"]);
    let k2 = Some("req-rev-2");
    let r_a = w.wc(&home, &w_sc, &gen_s, "동시 업무", k1).await;
    let r_b = oort_tok(&home, &w_sc, &origin, &rev_t).await;
    let r_c = w.wc(&home, &w_sc, &gen_s, "회수후", k2).await;
    for ro in [r_a, r_b, r_c] {
        let (so, se) = (stdout(&ro), stderr(&ro));
        assert!(code(&ro) == 3 && so.is_empty() && !se.contains("동시 업무") && !se.contains(cid));
        assert_no_leak("revoked create", &se, &wn);
    }
    assert_eq!(w.work_stats().await, (bc + 1, bn + 1));

    // text forms
    for args in [
        vec!["whoami"],
        vec!["channels"],
        vec!["read", "#general"],
        vec!["inbox"],
        vec!["search", "서연의"],
        vec!["members"],
        vec!["dm", "open", &peer_str],
        vec!["work", "list"],
        vec!["work", "get", &n1_s],
        vec!["work", "create", "#general", "텍스트 업무"],
    ] {
        let out = oort(&home, &args, None).await;
        assert_eq!(code(&out), 0, "{args:?}: {}", stderr(&out));
        assert!(!stdout(&out).contains(&card), "{args:?}");
    }

    // a channel the person is not in is a refusal with exit 5, whatever the reason
    let out = oort(&home, &["read", &hidden.to_string(), "--json"], None).await;
    assert_eq!(code(&out), 5, "{}", stderr(&out));

    // logout revokes on the server: the card is a 401 for anyone afterwards
    let out = ok_json("logout", &oort(&home, &["logout", "--json"], None).await);
    assert_eq!(out["serverRevocation"], "revoked");
    let after = w
        .http
        .get(w.dev_path("/self"))
        .bearer_auth(&card)
        .send()
        .await
        .expect("request");
    assert_eq!(after.status().as_u16(), 401);
    let out = oort(&home, &["whoami", "--json"], None).await;
    assert_eq!(code(&out), 3);
    let out = oort(&home, &["work", "list", "--json"], None).await;
    assert_eq!(code(&out), 3);
    let out = oort(&home, &["work", "get", &n1_s, "--json"], None).await;
    assert_eq!(code(&out), 3);
    assert!(stdout(&out).is_empty());
    let lo_c = ["work", "create", &gen_s, "로그아웃", "--json"];
    let out = oort(&home, &lo_c, None).await;
    assert!(code(&out) == 3 && stdout(&out).is_empty());
}

// ---------------------------------------------------------------------------
// the stdio bridge
// ---------------------------------------------------------------------------

fn rpc(id: u64, method: &str, params: Value) -> String {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn the_stdio_bridge_works_against_the_real_door() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    w.peer_says("서연의 글").await;
    let card = w.card().await;
    let home = Arc::new(Home::new());
    let origin = w.origin.clone();
    ok_json(
        "login",
        &oort(
            &home,
            &[
                "login",
                "--with-token",
                "--storage",
                "file",
                "--server",
                &origin,
                "--json",
            ],
            Some(&format!("{card}\n")),
        )
        .await,
    );

    let channel = w.general.to_string();
    let lines = vec![
        rpc(
            1,
            "initialize",
            // the shape Claude Code 2.1.312 sends: the extras are more than the real door accepts
            json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {
                "name": "claude-code", "title": "Claude Code", "version": "2.1.312",
                "description": "Anthropic's agentic coding tool", "websiteUrl": "https://claude.com/claude-code",
            }}),
        ),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string(),
        rpc(2, "tools/list", json!({})),
        rpc(
            3,
            "tools/call",
            json!({"name": "oort_me_whoami", "arguments": {}}),
        ),
        rpc(
            4,
            "tools/call",
            json!({"name": "oort_me_post", "arguments": {"channelId": channel, "clientMsgId": "abcdef12-1234-4234-8234-123456789abc", "body": "MCP에서 보낸 글"}}),
        ),
        rpc(
            5,
            "tools/call",
            json!({"name": "oort_me_read", "arguments": {"channelId": channel}}),
        ),
        rpc(6, "resources/list", json!({})),
        rpc(
            7,
            "tools/list",
            json!({"_meta": {
                "io.modelcontextprotocol/protocolVersion": MODERN,
                "io.modelcontextprotocol/clientCapabilities": {},
            }}),
        ),
    ];
    let output = {
        let home = home.clone();
        tokio::task::spawn_blocking(move || {
            let mut child = home
                .command()
                .args(["mcp", "--anywhere"])
                .stdin(Stdio::piped())
                .spawn()
                .expect("spawn oort mcp");
            {
                let mut stdin = child.stdin.take().expect("stdin");
                for line in &lines {
                    stdin.write_all(line.as_bytes()).expect("write");
                    stdin.write_all(b"\n").expect("write");
                }
            }
            child.wait_with_output().expect("wait")
        })
        .await
        .expect("join")
    };
    assert_eq!(code(&output), 0, "{}", stderr(&output));
    let answers: Vec<Value> = stdout(&output)
        .lines()
        .map(|line| {
            serde_json::from_str(line)
                .unwrap_or_else(|error| panic!("not JSON ({error}): {line:?}"))
        })
        .collect();
    assert_eq!(answers.len(), 7, "{answers:?}");
    assert_eq!(answers[0]["result"]["protocolVersion"], LEGACY);
    assert_eq!(answers[0]["result"]["serverInfo"]["name"], "oort-me");
    let tools: Vec<&str> = answers[1]["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    // This card is limited to no project, so the two that take a project's work are not listed.
    let expected: Vec<&str> = momo_mcp::human::HUMAN_TOOL_CATALOG
        .iter()
        .map(|tool| tool.name)
        .filter(|name| !matches!(*name, "oort_me_work_take" | "oort_me_work_hand_off"))
        .collect();
    assert_eq!(tools.len(), 18, "{tools:?}");
    assert_eq!(tools, expected, "{tools:?}");
    assert!(
        tools.iter().all(|name| name.starts_with("oort_me_")),
        "{tools:?}"
    );
    assert_eq!(answers[2]["result"]["isError"], false);
    assert_eq!(answers[2]["result"]["structuredContent"]["kind"], "card");
    assert_eq!(answers[3]["result"]["isError"], false, "{}", answers[3]);
    assert_eq!(answers[3]["result"]["structuredContent"]["sentVia"], "dev");
    let read = answers[4]["result"]["structuredContent"]["messages"].to_string();
    assert!(
        read.contains("MCP에서 보낸 글") && read.contains("서연의 글"),
        "{read}"
    );
    assert_eq!(answers[5]["error"]["code"], -32601, "{}", answers[5]);
    assert!(
        answers[6]["result"]["tools"].is_array(),
        "the 2026 era is served: {}",
        answers[6]
    );
    assert!(!stdout(&output).contains(&card) && !stderr(&output).contains(&card));

    let rows = w.messages_with("MCP에서 보낸 글").await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0.as_deref(), Some("dev"));
    assert_eq!(rows[0].1, w.person);
}

// ---------------------------------------------------------------------------
// the browser path
// ---------------------------------------------------------------------------

/// `oort login --no-browser` running, with the URL it printed.
struct PendingLogin {
    child: std::process::Child,
    url: Url,
    /// Everything it wrote to standard error so far (the address included) and the reader that
    /// keeps collecting the rest.
    seen: Vec<String>,
    receiver: std::sync::mpsc::Receiver<String>,
    reader: std::thread::JoinHandle<()>,
}

fn start_browser_login(home: &Arc<Home>, origin: &str, name: &str) -> PendingLogin {
    browser_login(home.command(), origin, name)
}

/// `command` is `oort`, wherever it was put.
fn browser_login(mut command: std::process::Command, origin: &str, name: &str) -> PendingLogin {
    if command.get_current_dir().is_some() {
        // Only the attached-folder tests go somewhere, and they go there to attach it.
        command.args(["login", "--here"]);
    } else {
        command.arg("login");
    }
    let mut child = command
        .args([
            "--no-browser",
            "--storage",
            "file",
            "--name",
            name,
            "--server",
            origin,
            "--json",
        ])
        .spawn()
        .expect("spawn oort login");
    let reader = BufReader::new(child.stderr.take().expect("stderr"));
    let (sender, receiver) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in reader.lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
    let mut seen = Vec::new();
    let url = loop {
        let line = receiver
            .recv_timeout(Duration::from_secs(20))
            .expect("the CLI prints the approval address");
        seen.push(line.clone());
        if line.starts_with("http://") || line.starts_with("https://") {
            break Url::parse(&line).expect("an address");
        }
    };
    PendingLogin {
        child,
        url,
        seen,
        receiver,
        reader,
    }
}

impl PendingLogin {
    fn param(&self, name: &str) -> String {
        self.url
            .query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
            .unwrap_or_else(|| panic!("no `{name}` in {}", self.url))
    }

    fn port(&self) -> u16 {
        Url::parse(&self.param("redirect_uri"))
            .expect("redirect")
            .port()
            .expect("port")
    }

    /// Wait for the CLI to end; its standard error is everything it wrote, in order.
    async fn finish(self) -> std::process::Output {
        tokio::task::spawn_blocking(move || {
            let mut output = self.child.wait_with_output().expect("wait");
            self.reader.join().expect("reader");
            let mut lines = self.seen;
            lines.extend(self.receiver.try_iter());
            output.stderr = lines.join("\n").into_bytes();
            output
        })
        .await
        .expect("join")
    }
}

impl World {
    /// The browser's half: follow the authorize address to the consent screen and return the signed
    /// request it carries.
    async fn consent_request(&self, login: &PendingLogin) -> String {
        let reply = self
            .http
            .get(login.url.clone())
            .send()
            .await
            .expect("authorize");
        assert_eq!(reply.status().as_u16(), 302, "authorize");
        let location = reply
            .headers()
            .get("location")
            .expect("Location")
            .to_str()
            .expect("text")
            .to_string();
        assert!(location.starts_with(CONSENT_URL), "{location}");
        Url::parse(&location)
            .expect("consent address")
            .query_pairs()
            .find(|(key, _)| key == "request")
            .map(|(_, value)| value.into_owned())
            .expect("a request envelope")
    }

    async fn decide(&self, verb: &str, body: Value) -> reqwest::Response {
        self.http
            .post(self.dev_path(&format!("/authorization-requests/{verb}")))
            .bearer_auth(&self.jwt)
            .json(&body)
            .send()
            .await
            .expect("decision")
    }

    /// Approve with the right password and the given scopes; the loopback address to visit.
    async fn approve(&self, request: &str, scopes: Option<&[&str]>) -> String {
        let mut body = json!({"request": request, "currentPassword": PASSWORD});
        if let Some(scopes) = scopes {
            body["approvedScopes"] = json!(scopes);
        }
        self.approve_as(body).await
    }

    async fn approve_as(&self, body: Value) -> String {
        let reply = self.decide("approve", body).await;
        assert_eq!(reply.status().as_u16(), 200);
        reply.json::<Value>().await.expect("json")["redirectTo"]
            .as_str()
            .expect("redirectTo")
            .to_string()
    }

    async fn visit(&self, address: &str) {
        let reply = self
            .http
            .get(address)
            .send()
            .await
            .expect("loopback callback");
        assert_eq!(
            reply.status().as_u16(),
            200,
            "the receiver answers its one callback"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn a_browser_approval_logs_in_and_the_session_rotates_and_survives_nothing_it_should_not() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    w.peer_says("서연의 글").await;
    let home = Arc::new(Home::new());

    // 1. 「읽기만」: the person approves without choosing more
    let pending = start_browser_login(&home, &w.origin, "시험 노트북");
    assert_eq!(pending.param("client_id"), "oort-cli");
    assert_eq!(pending.param("code_challenge_method"), "S256");
    assert_eq!(pending.param("resource"), format!("{}/v1/mcp/me", w.origin));
    let request = w.consent_request(&pending).await;
    let callback = w.approve(&request, None).await;
    assert!(
        callback.starts_with(&format!("http://127.0.0.1:{}/callback?", pending.port())),
        "{callback}"
    );
    w.visit(&callback).await;
    let out = pending.finish().await;
    let login = ok_json("browser login", &out);
    assert_eq!(login["method"], "browser");
    assert_eq!(
        login["scopes"],
        json!([
            "dev:identity",
            "dev:channels:read",
            "dev:messages:read",
            "dev:inbox:read"
        ])
    );
    let leaked = format!("{}{}", stdout(&out), stderr(&out));
    assert!(
        !leaked.contains("momo_dev"),
        "no token in what the login printed"
    );

    let who = ok_json("whoami", &oort(&home, &["whoami", "--json"], None).await);
    assert_eq!(who["credential"]["kind"], "session");
    assert_eq!(who["credential"]["deviceName"], "시험 노트북");
    assert!(
        who["lineageExpiresAt"].is_string(),
        "a login has an absolute cap: {who}"
    );
    let post = oort(
        &home,
        &["post", "#general", "읽기만으로는 못 보내요", "--json"],
        None,
    )
    .await;
    assert_eq!(code(&post), 4, "{}", stderr(&post));
    assert_eq!(json_of(&stderr(&post))["code"], "dev_scope_denied");
    assert!(w.messages_with("읽기만으로는 못 보내요").await.is_empty());
    let members_denied = oort(&home, &["members", "--json"], None).await;
    assert_eq!(code(&members_denied), 4, "{}", stderr(&members_denied));
    assert_eq!(
        json_of(&stderr(&members_denied))["code"],
        "dev_scope_denied"
    );
    let work_denied = oort(&home, &["work", "list", "--json"], None).await;
    assert_eq!(code(&work_denied), 4, "{}", stderr(&work_denied));
    assert_eq!(json_of(&stderr(&work_denied))["code"], "dev_scope_denied");
    let n_br = w.seed_work_item(w.general, "브라우저 업무").await;
    let br_s = n_br.to_string();
    let br_a = ["work", "get", &br_s, "--json"];
    let wg_d = oort(&home, &br_a, None).await;
    assert_eq!(code(&wg_d), 4, "{}", stderr(&wg_d));
    assert!(stdout(&wg_d).is_empty() && json_of(&stderr(&wg_d))["code"] == "dev_scope_denied");
    let br_c = ["work", "create", "#general", "브라우저 생성", "--json"];
    let wc_d = oort(&home, &br_c, None).await;
    assert_eq!(code(&wc_d), 4, "{}", stderr(&wc_d));
    assert!(stdout(&wc_d).is_empty() && json_of(&stderr(&wc_d))["code"] == "dev_scope_denied");
    ok_json(
        "read works",
        &oort(&home, &["read", "#general", "--json"], None).await,
    );

    // 2. a second login with every scope the CLI asks for chosen on the consent screen
    let pending = start_browser_login(&home, &w.origin, "시험 노트북");
    let request = w.consent_request(&pending).await;
    let callback = w.approve(&request, Some(&REQUESTED_SCOPES)).await;
    w.visit(&callback).await;
    let login = ok_json("browser login (all)", &pending.finish().await);
    assert_eq!(login["scopes"], json!(REQUESTED_SCOPES));
    let w_out = oort(&home, &["work", "list", "--json"], None).await;
    ok_json("work list after approval", &w_out);
    let wg_ok = ok_json("work get after approval", &oort(&home, &br_a, None).await);
    assert_eq!(wg_ok["workItem"]["number"], n_br);
    let wc_ok = ok_json("work create ok", &oort(&home, &br_c, None).await);
    assert_eq!(wc_ok["workItem"]["createdVia"], "dev");
    let posted = ok_json(
        "post",
        &oort(
            &home,
            &["post", "#general", "세션으로 보낸 글", "--json"],
            None,
        )
        .await,
    );
    assert_eq!(posted["message"]["sentVia"], "dev");
    assert_eq!(w.messages_with("세션으로 보낸 글").await[0].1, w.person);

    // 3. the access half lapses: the next command rotates the pair, once, and keeps working
    let store = Store::locate(Some(&home.xdg()), None).expect("store");
    let current = store.current().expect("current").expect("a profile");
    let backend = store.file_backend();
    let mut saved = backend
        .load(&current.key())
        .expect("load")
        .expect("credential");
    let spent_refresh = saved.refresh.clone().expect("a refresh half");
    let spent_access = saved.access.clone();
    saved.access_expires_at_ms = Some(common::now_ms() - 60_000);
    backend
        .save(&current.key(), &saved)
        .expect("expire locally");
    let before = w
        .rows("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev'")
        .await;
    ok_json(
        "whoami after expiry",
        &oort(&home, &["whoami", "--json"], None).await,
    );
    let rotated = backend
        .load(&current.key())
        .expect("load")
        .expect("credential");
    assert_ne!(
        rotated.access.expose(),
        spent_access.expose(),
        "a new access half"
    );
    assert_ne!(
        rotated.refresh.expect("refresh").expose(),
        spent_refresh.expose(),
        "a new refresh half"
    );
    assert!(rotated.access_expires_at_ms.expect("expiry") > common::now_ms());
    let after = w
        .rows("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev'")
        .await;
    assert!(
        after > before,
        "rotation wrote a new pair ({before} → {after})"
    );

    // 4. the spent refresh half, presented by anyone, ends the whole login (reuse = theft)
    let reuse = w
        .http
        .post(format!("{}/v1/oauth/token", w.origin))
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", spent_refresh.expose()),
            ("client_id", "oort-cli"),
        ])
        .send()
        .await
        .expect("token");
    assert_eq!(reuse.status().as_u16(), 400);
    let out = oort(&home, &["whoami", "--json"], None).await;
    assert_eq!(code(&out), 3, "{}", stderr(&out));
    assert!(matches!(
        json_of(&stderr(&out))["code"].as_str(),
        Some("login_required" | "login_expired")
    ));
    assert!(!stderr(&out).contains("momo_dev"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn a_callback_that_is_not_ours_ends_the_login_before_anything_is_exchanged() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let home = Arc::new(Home::new());

    // a wrong state, as a page that guessed the port would send
    let pending = start_browser_login(&home, &w.origin, "시험 노트북");
    let (port, origin) = (pending.port(), w.origin.clone());
    w.visit(&format!(
        "http://127.0.0.1:{port}/callback?code=guess&state=WRONG&iss={}",
        reqwest::Url::parse(&origin)
            .expect("url")
            .as_str()
            .trim_end_matches('/')
    ))
    .await;
    let out = pending.finish().await;
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(error_doc(&out)["code"], "state_mismatch");

    // the right state from the wrong issuer
    let pending = start_browser_login(&home, &w.origin, "시험 노트북");
    let (port, state) = (pending.port(), pending.param("state"));
    w.visit(&format!(
        "http://127.0.0.1:{port}/callback?code=guess&state={state}&iss=https://evil.example"
    ))
    .await;
    let out = pending.finish().await;
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(error_doc(&out)["code"], "iss_mismatch");

    // a denial on the consent screen
    let pending = start_browser_login(&home, &w.origin, "시험 노트북");
    let request = w.consent_request(&pending).await;
    let reply = w.decide("deny", json!({"request": request})).await;
    assert_eq!(reply.status().as_u16(), 200);
    let target = reply.json::<Value>().await.expect("json")["redirectTo"]
        .as_str()
        .expect("redirectTo")
        .to_string();
    w.visit(&target).await;
    let out = pending.finish().await;
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(error_doc(&out)["code"], "consent_denied");

    // and none of it opened a session or left a credential behind
    assert_eq!(
        w.rows("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev'")
            .await,
        0
    );
    assert!(!home.oort_dir().join("current.json").exists());
    let out = oort(&home, &["whoami", "--json"], None).await;
    assert_eq!(code(&out), 3);
}

// ---------------------------------------------------------------------------
// a folder attached to a project
// ---------------------------------------------------------------------------

const WORK: [&str; 4] = [
    "dev:identity",
    "dev:work:read",
    "dev:work:write",
    "dev:work:report",
];

impl World {
    async fn as_person(&self, method: reqwest::Method, path: &str, body: Value) -> Value {
        let url = format!("{}/v1/workspaces/{}{path}", self.origin, self.ws);
        let request = self.http.request(method, url).bearer_auth(&self.jwt);
        let reply = request.json(&body).send().await.expect("call");
        let status = reply.status();
        let text = reply.text().await.expect("text");
        assert!(status.is_success(), "{path}: {status} {text}");
        serde_json::from_str(&text).expect("JSON")
    }

    /// A project of the person's, with one item in it.
    async fn project_with(&self, name: &str, title: &str) -> String {
        let post = reqwest::Method::POST;
        let body = json!({"name": name, "template": "development"});
        let made = self.as_person(post.clone(), "/projects", body).await;
        let id = made["project"]["id"].as_str().expect("id").to_string();
        let body = json!({"title": title, "projectId": id});
        self.as_person(post, "/work-items", body).await;
        id
    }

    /// A card for that project's work only: its id and its secret.
    async fn project_card(&self, project: &str, tool: &str) -> (String, String) {
        let body = json!({"name": "달무리 노트북", "tool": tool, "scopes": WORK,
                          "currentPassword": PASSWORD, "projectId": project});
        let made = self
            .as_person(reqwest::Method::POST, "/dev-access/credentials", body)
            .await;
        let text = |value: &Value| value.as_str().expect("text").to_string();
        (text(&made["id"]), text(&made["token"]))
    }

    /// Is any half of this connection — a card, or a login's session — still good?
    async fn is_alive(&self, connection: &str) -> bool {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev' \
                AND (id = $2 OR session_id = $2) AND revoked_at IS NULL",
        )
        .bind(self.ws)
        .bind(Uuid::parse_str(connection).expect("an id"))
        .fetch_one(&self.su)
        .await
        .expect("count");
        count > 0
    }
}

async fn oort_in(
    home: &Arc<Home>,
    folder: &std::path::Path,
    args: &[&str],
    stdin: Option<String>,
) -> std::process::Output {
    let mut command = home.command();
    command.current_dir(folder).args(args).stdin(Stdio::piped());
    run_command(command, stdin).await
}

async fn run_command(
    mut command: std::process::Command,
    stdin: Option<String>,
) -> std::process::Output {
    tokio::task::spawn_blocking(move || {
        let mut child = command.spawn().expect("spawn oort");
        let mut input = child.stdin.take().expect("stdin");
        let _ = input.write_all(stdin.unwrap_or_default().as_bytes());
        drop(input);
        child.wait_with_output().expect("wait")
    })
    .await
    .expect("join")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn an_attached_folder_works_on_its_own_project_and_its_connection_ends_with_it() {
    let _guard = test_lock().await;
    let w = World::boot_with(true).await;
    let home = Arc::new(Home::new());
    let folder = |name: &str| {
        let at = home.account().join("w").join(name);
        std::fs::create_dir_all(at.join(".git")).expect("folder");
        at
    };
    let (app, other, third, plain) = (
        folder("app"),
        folder("other"),
        folder("third"),
        folder("plain"),
    );
    let payments = w.project_with("달무리 결제", "결제 붙이기").await;
    let phone = w.project_with("달무리 폰", "폰 고치기").await;
    let attach = [
        "login",
        "--here",
        "--with-token",
        "--storage",
        "file",
        "--server",
        &w.origin,
        "--json",
    ];

    // 1. what the server says about a card is what the list says about the folder
    let (app_id, app_token) = w.project_card(&payments, "claude_code").await;
    let (other_id, other_token) = w.project_card(&phone, "codex").await;
    for (at, id, token, project, tool) in [
        (&app, &app_id, &app_token, &payments, "claude_code"),
        (&other, &other_id, &other_token, &phone, "codex"),
    ] {
        let out = oort_in(&home, at, &attach, Some(format!("{token}\n"))).await;
        let made = ok_json("login --here", &out);
        assert_eq!(made["method"], "token");
        assert_eq!(made["attached"]["connectionId"], id.as_str());
        assert_eq!(made["attached"]["projectId"], project.as_str());
        assert_eq!(made["attached"]["tool"], tool);
        assert_no_leak(
            "login --here",
            &format!("{}{}", stdout(&out), stderr(&out)),
            &leak_needles(token),
        );
    }
    let list = ok_json(
        "attached",
        &oort_in(&home, &plain, &["attached", "--json"], None).await,
    );
    assert_eq!(list["schema"], "oort.cli.attached.v1");
    let rows = list["attached"].as_array().expect("rows");
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(row["memberId"], w.person.to_string());
        assert_eq!(row["workspaceId"], w.ws.to_string());
        assert_eq!(row["state"], "on");
    }

    // 2. each folder's work is its project's
    for (at, name, project, title) in [
        (&app, "app", &payments, "결제 붙이기"),
        (&other, "other", &phone, "폰 고치기"),
    ] {
        let work = ok_json(
            "work list",
            &oort_in(&home, at, &["work", "list", "--json"], None).await,
        );
        assert_eq!(
            work["attached"],
            json!({"folder": name, "projectId": project})
        );
        let titles: Vec<&str> = work["workItems"]
            .as_array()
            .expect("items")
            .iter()
            .filter_map(|item| item["title"].as_str())
            .collect();
        assert_eq!(titles, [title]);
    }

    // 3. the bridge: both handshakes name the folder, and the newer era is in the specification's shape
    let modern = |id: u64, method: &str, mut params: Value| {
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": {"name": "tool", "version": "1"},
            "io.modelcontextprotocol/clientCapabilities": {},
        });
        rpc(id, method, params)
    };
    let hello = json!({"protocolVersion": LEGACY, "capabilities": {}, "clientInfo": {"name": "tool", "version": "1"}});
    let who = json!({"name": "oort_me_whoami", "arguments": {}});
    let lines = [
        rpc(1, "initialize", hello),
        modern(2, "server/discover", json!({})),
        modern(3, "tools/list", json!({})),
        modern(4, "tools/call", who),
    ]
    .join("\n")
        + "\n";
    let out = oort_in(
        &home,
        &app,
        &["mcp", "--tool", "claude_code"],
        Some(lines.clone()),
    )
    .await;
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let answers: Vec<Value> = stdout(&out).lines().map(json_of).collect();
    assert_eq!(answers.len(), 4, "{answers:?}");
    for handshake in &answers[..2] {
        let said = handshake["result"]["instructions"]
            .as_str()
            .unwrap_or_default();
        assert!(said.contains("「app」"), "{handshake}");
    }
    assert_eq!(answers[1]["result"]["supportedVersions"], json!([MODERN]));
    let discovery = &answers[1]["result"];
    assert_eq!(discovery["ttlMs"], 0, "discovery belongs to one folder");
    assert!(discovery["_meta"]["io.modelcontextprotocol/serverInfo"].is_object());
    assert!(discovery.get("protocolVersion").is_none());
    assert!(discovery.get("serverInfo").is_none());
    for answer in &answers[1..] {
        let result = answer["result"].as_object().expect("a result");
        assert_eq!(result["resultType"], "complete", "{answer}");
        assert!(!result.contains_key("cache"), "{answer}");
    }
    let tools = answers[2]["result"]["tools"].to_string();
    assert!(
        tools.contains("oort_me_work_take"),
        "a project's work can be taken: {tools}"
    );
    assert_eq!(
        answers[3]["result"]["structuredContent"]["id"],
        app_id.as_str()
    );

    // The very lines two real tools write in that era (Claude Code 2.1.354 and Codex 0.177.3, written down on the way
    // into this command), every key as it was and only the values of ids and paths made up: more than the door has
    // seen from a test that writes its own.
    let claude = json!({
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientInfo": {
            "name": "claude-code", "title": "Claude Code", "version": "2.1.354",
            "description": "Anthropic's agentic coding tool", "websiteUrl": "https://claude.com/claude-code"},
        "io.modelcontextprotocol/clientCapabilities": {
            "roots": {"listChanged": true}, "elicitation": {"form": {}, "url": {}}},
    });
    let codex = json!({
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientInfo": {
            "name": "codex-mcp-client", "title": "Codex", "version": "0.177.3"},
        "io.modelcontextprotocol/clientCapabilities": {
            "experimental": {"codex/auth-change": {}}, "extensions": {"codex/connection-lease": {}},
            "elicitation": {"form": {}, "url": {}}},
    });
    let with = |meta: &Value, more: Value| {
        let mut meta = meta.clone();
        for (key, value) in more.as_object().expect("an object") {
            meta[key] = value.clone();
        }
        meta
    };
    let turn = json!({
        "session_id": "s", "thread_id": "t", "model": "m", "turn_id": "u", "turn_started_at_unix_ms": 1_798_298_920_716_i64,
        "thread_source": "user", "turn_trigger": "exec", "sandbox": "seatbelt", "sandbox_mode": "read-only",
        "auto_review_enabled": false, "node_repl_auto_review_required": false, "node_repl_disabled": false,
        "workspaces": {"/people/one/w/secret-name": {"has_changes": false}}, "codex_version": "0.177.3"});
    let real = [
        json!({"jsonrpc": "2.0", "id": "server-discover-probe-1", "method": "server/discover", "params": {"_meta": claude}}),
        json!({"method": "tools/list", "jsonrpc": "2.0", "id": 0, "params": {"_meta": claude}}),
        json!({"method": "tools/call", "params": {"name": "oort_me_whoami", "arguments": {},
               "_meta": with(&claude, json!({"claudecode/toolUseId": "toolu_1", "progressToken": 1}))},
               "jsonrpc": "2.0", "id": 1}),
        json!({"jsonrpc": "2.0", "id": 10, "method": "server/discover", "params": {"_meta": codex}}),
        json!({"jsonrpc": "2.0", "id": 11, "method": "tools/list", "params": {"_meta": with(&codex, json!({"progressToken": 0}))}}),
        json!({"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": {
               "_meta": with(&codex, json!({"callId": "call_1", "x-codex-turn-metadata": turn, "threadId": "t",
                                            "sessionId": "s", "windowId": "s:0", "itemId": "fc_1", "progressToken": 1})),
               "arguments": {}, "name": "oort_me_whoami"}}),
    ];
    let said: String = real.iter().map(|line| format!("{line}\n")).collect();
    let out = oort_in(&home, &app, &["mcp", "--tool", "claude_code"], Some(said)).await;
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let answers: Vec<Value> = stdout(&out).lines().map(json_of).collect();
    assert_eq!(answers.len(), real.len(), "{answers:?}");
    for (answer, asked) in answers.iter().zip(&real) {
        assert_eq!(answer["id"], asked["id"]);
        assert_eq!(
            answer["result"]["resultType"], "complete",
            "{} → {answer}",
            asked["method"]
        );
    }
    for call in [&answers[2], &answers[5]] {
        assert_eq!(
            call["result"]["structuredContent"]["id"],
            app_id.as_str(),
            "{call}"
        );
    }

    // 4. nowhere else: a folder nothing is attached to is quiet, and the card itself is refused there
    let out = oort_in(
        &home,
        &plain,
        &["mcp", "--tool", "claude_code"],
        Some(lines),
    )
    .await;
    let answers: Vec<Value> = stdout(&out).lines().map(json_of).collect();
    assert_eq!(answers[0]["result"]["capabilities"], json!({}));
    assert_eq!(answers[2]["result"]["tools"], json!([]));
    let mut command = home.command();
    command
        .current_dir(&plain)
        .env("OORT_TOKEN", &app_token)
        .args(["work", "list", "--json", "--server", &w.origin])
        .stdin(Stdio::piped());
    let out = run_command(command, None).await;
    assert_eq!(code(&out), 3, "{}", stderr(&out));
    assert_eq!(error_doc(&out)["code"], "attachment_required");

    // 5. a browser approval, where the person names the project and the tool
    let mut command = home.command();
    command.current_dir(&third);
    let pending = browser_login(command, &w.origin, "달무리 노트북");
    let request = w.consent_request(&pending).await;
    let body = json!({"request": request, "currentPassword": PASSWORD, "approvedScopes": WORK,
                      "projectId": payments, "tool": "codex"});
    let callback = w.approve_as(body).await;
    w.visit(&callback).await;
    let made = ok_json("login --here (browser)", &pending.finish().await);
    assert_eq!(
        (&made["method"], &made["attached"]["tool"]),
        (&json!("browser"), &json!("codex"))
    );
    let third_id = made["attached"]["connectionId"]
        .as_str()
        .expect("id")
        .to_string();
    // its access half lapses: the next command rotates the pair and the marks stay
    let kept = home.account().join(".config/oort/attached");
    let session = std::fs::read_dir(kept)
        .expect("attached")
        .map(|entry| entry.expect("entry").path())
        .find(|path| {
            let text = std::fs::read_to_string(path).expect("read");
            text.contains(&third_id)
        })
        .expect("its file");
    let read = || json_of(&std::fs::read_to_string(&session).expect("read"));
    let mut stale = read();
    stale["accessExpiresAtMs"] = json!(common::now_ms() - 60_000);
    std::fs::write(&session, stale.to_string()).expect("write");
    let work = ok_json(
        "work list",
        &oort_in(&home, &third, &["work", "list", "--json"], None).await,
    );
    assert_eq!(work["attached"]["projectId"], payments.as_str());
    let fresh = read();
    assert_ne!(fresh["refresh"], stale["refresh"]);
    for mark in [
        "server",
        "workspaceId",
        "connectionId",
        "memberId",
        "projectId",
        "tool",
        "rootId",
        "place",
    ] {
        assert_eq!(fresh[mark], stale[mark], "{mark}");
    }

    // 6. an approval that names no project is refused, and the session it opened is closed again
    let before = w
        .rows("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev' AND revoked_at IS NULL")
        .await;
    let mut command = home.command();
    command.current_dir(&plain);
    let pending = browser_login(command, &w.origin, "달무리 노트북");
    let request = w.consent_request(&pending).await;
    let callback = w.approve(&request, Some(&WORK)).await;
    w.visit(&callback).await;
    let out = pending.finish().await;
    assert_eq!(code(&out), 2, "{}", stderr(&out));
    assert_eq!(error_doc(&out)["code"], "not_one_project");
    let after = w
        .rows("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev' AND revoked_at IS NULL")
        .await;
    assert_eq!(after, before);

    // 7. detaching ends the connection on the server; one that is over already is told so
    for (at, id) in [(&app, &app_id), (&third, &third_id)] {
        assert!(w.is_alive(id).await);
        let gone = ok_json(
            "logout --here",
            &oort_in(&home, at, &["logout", "--here", "--json"], None).await,
        );
        assert_eq!(
            (&gone["serverRevocation"], &gone["localRemoved"]),
            (&json!("revoked"), &json!(true))
        );
        assert!(!w.is_alive(id).await);
    }
    let path = format!("/dev-access/credentials/{other_id}");
    w.as_person(reqwest::Method::DELETE, &path, json!({})).await;
    let gone = ok_json(
        "logout --here",
        &oort_in(&home, &other, &["logout", "--here", "--json"], None).await,
    );
    assert_eq!(gone["serverRevocation"], "already_ended");
    let list = ok_json(
        "attached",
        &oort_in(&home, &plain, &["attached", "--json"], None).await,
    );
    assert_eq!(list["attached"], json!([]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn an_attached_connection_is_seen_replaced_and_ended_on_real_rows() {
    let _guard = test_lock().await;
    let w = World::boot_with(true).await;
    let home = Arc::new(Home::new());
    let folder = |name: &str| {
        let at = home.account().join("w").join(name);
        std::fs::create_dir_all(at.join(".git")).expect("folder");
        at
    };
    let (app, session, card) = (folder("app"), folder("session"), folder("card"));
    let attach = async |at: &std::path::Path, token: &str| {
        let args = ["login", "--here", "--with-token", "--storage", "file"];
        let args = [&args[..], &["--server", &w.origin]].concat();
        let out = oort_in(&home, at, &args, Some(format!("{token}\n"))).await;
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        out
    };
    let attached = async || {
        let out = oort_in(&home, &app, &["attached", "--json"], None).await;
        ok_json("attached", &out)["attached"].clone()
    };
    let get = reqwest::Method::GET;

    // 1. which connection has the work: the app and this computer say one number
    let payments = w.project_with("달무리 결제", "결제 붙이기").await;
    let (first, token) = w.project_card(&payments, "claude_code").await;
    attach(&app, &token).await;
    let out = oort_in(&home, &app, &["work", "take", "--json"], None).await;
    let number = ok_json("work take", &out)["work"]["number"].to_string();
    let holder = async || {
        let list = "/work-items?view=mine_or_confirm";
        let list = w.as_person(get.clone(), list, Value::Null).await;
        let steps = format!("/work-items/{number}/steps");
        let steps = w.as_person(get.clone(), &steps, Value::Null).await;
        let told = steps["steps"][0]["holderConnectionId"].clone();
        assert_eq!(list["workItems"][0]["now"]["holderConnectionId"], told);
        told
    };
    assert_eq!(attached().await[0]["connectionId"], first.as_str());
    assert_eq!(holder().await, first.as_str());

    // 2. attached again: the old card is over, and the work it held is taken over by hand
    let (second, token) = w.project_card(&payments, "claude_code").await;
    let out = attach(&app, &token).await;
    assert!(stderr(&out).contains("--takeover"), "{}", stderr(&out));
    assert!(!w.is_alive(&first).await && w.is_alive(&second).await);
    assert_eq!(holder().await, first.as_str(), "it does not come along");
    let take = ["work", "take", &number, "--takeover", "--json"];
    ok_json(
        "work take --takeover",
        &oort_in(&home, &app, &take, None).await,
    );
    assert_eq!(holder().await, second.as_str());

    // 3. ended in the app while a tool has it open
    let kept = || {
        std::fs::read_dir(home.account().join(".config/oort/attached"))
            .expect("attached")
            .count()
    };
    let mut command = home.command();
    command.current_dir(&app).arg("mcp");
    let list = rpc(2, "tools/list", json!({}));
    let mut open = tokio::task::block_in_place(|| {
        let (mut open, hello) = common::desk::Open::start(&mut command);
        assert!(hello["result"].is_object(), "{hello}");
        assert!(open.ask(&list)["result"].is_object());
        open
    });
    let path = format!("/dev-access/credentials/{second}");
    w.as_person(reqwest::Method::DELETE, &path, json!({})).await;
    let answer = tokio::task::block_in_place(|| open.ask(&list));
    let said = answer["error"]["message"].as_str().expect("why");
    assert!(said.contains("끝났어요"), "{said}");
    assert_eq!(
        (&attached().await[0]["state"], kept()),
        (&json!("ended"), 0)
    );
    let out = oort_in(&home, &app, &["work", "list", "--json"], None).await;
    assert_eq!(
        (code(&out), &error_doc(&out)["code"]),
        (3, &json!("attachment_ended"))
    );
    tokio::task::block_in_place(|| open.close());

    // 4. out of the project and back in it: a login and a card are both still attached
    let as_peer = async |method: reqwest::Method, path: &str, body: Value| {
        let url = format!("{}/v1/workspaces/{}{path}", w.origin, w.ws);
        let request = w.http.request(method, url).bearer_auth(&w.peer_jwt);
        let reply = request.json(&body).send().await.expect("call");
        let status = reply.status();
        let text = reply.text().await.expect("text");
        assert!(status.is_success(), "{path}: {status} {text}");
        text
    };
    let post = reqwest::Method::POST;
    let body = json!({"name": "서연의 프로젝트", "template": "development"});
    let theirs = json_of(&as_peer(post.clone(), "/projects", body).await);
    let theirs = theirs["project"]["id"].as_str().expect("id").to_string();
    let seats = format!("/projects/{theirs}/members");
    let seat = json!({"memberId": w.person});
    as_peer(post.clone(), &seats, seat.clone()).await;
    let (_, token) = w.project_card(&theirs, "codex").await;
    attach(&card, &token).await;
    let approve = async |command: std::process::Command, choice: Value| {
        let pending = browser_login(command, &w.origin, "달무리 노트북");
        let mut body = json!({"request": w.consent_request(&pending).await,
                              "currentPassword": PASSWORD, "approvedScopes": WORK});
        for (key, value) in choice.as_object().expect("an object") {
            body[key] = value.clone();
        }
        w.visit(&w.approve_as(body).await).await;
        pending.finish().await
    };
    let mut command = home.command();
    command.current_dir(&session);
    let out = approve(command, json!({"projectId": theirs, "tool": "claude_code"})).await;
    let made = ok_json("login --here (browser)", &out);
    let lineage = made["attached"]["connectionId"].as_str().expect("id");
    let lapse = || {
        for entry in std::fs::read_dir(home.account().join(".config/oort/attached")).expect("kept")
        {
            let path = entry.expect("entry").path();
            let mut kept = json_of(&std::fs::read_to_string(&path).expect("read"));
            if kept["form"] == "session" {
                kept["accessExpiresAtMs"] = json!(common::now_ms() - 60_000);
                std::fs::write(&path, kept.to_string()).expect("write");
            }
        }
    };
    lapse();
    let work = ["work", "list", "--json"];
    let my_seat = format!("{seats}/{}", w.person);
    as_peer(reqwest::Method::DELETE, &my_seat, json!({})).await;
    let out = oort_in(&home, &session, &work, None).await;
    assert_eq!(
        (code(&out), &error_doc(&out)["code"]),
        (3, &json!("login_expired"))
    );
    let out = oort_in(&home, &card, &work, None).await;
    if code(&out) == 0 {
        assert_eq!(json_of(&stdout(&out))["workItems"], json!([]));
    } else {
        assert_eq!(code(&out), 5, "{}", stderr(&out));
    }
    assert_eq!(kept(), 2);
    as_peer(post, &seats, seat).await;
    for at in [&session, &card] {
        ok_json(
            "back in the project",
            &oort_in(&home, at, &work, None).await,
        );
    }
    let rows = attached().await;
    let states: Vec<&Value> = rows
        .as_array()
        .expect("rows")
        .iter()
        .map(|row| &row["state"])
        .collect();
    assert_eq!(states, ["ended", "on", "on"]);
    assert!(w.is_alive(lineage).await);

    // 5. a project's approval is not the one login, and no session is left of it
    let live = "SELECT count(*) FROM token WHERE workspace_id = $1 AND kind::text = 'dev' AND revoked_at IS NULL";
    let before = w.rows(live).await;
    let out = approve(
        home.command(),
        json!({"projectId": payments, "tool": "codex"}),
    )
    .await;
    assert_eq!(
        (code(&out), &error_doc(&out)["code"]),
        (2, &json!("login_needs_here"))
    );
    assert_eq!(w.rows(live).await, before);
    assert!(!home.oort_dir().join("current.json").exists());

    // 6. the one login, twice: the lineage before it is over
    let mut logins = Vec::new();
    for _ in 0..2 {
        ok_json("login", &approve(home.command(), json!({})).await);
        let who = ok_json("whoami", &oort(&home, &["whoami", "--json"], None).await);
        logins.push(who["credential"]["id"].as_str().expect("id").to_string());
    }
    assert_ne!(logins[0], logins[1]);
    assert!(!w.is_alive(&logins[0]).await && w.is_alive(&logins[1]).await);
}
