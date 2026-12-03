//! #6185 / ADR-0151 증보 11 — one conversation's pictures and videos (`GET …/channels/{ch}/attachments`)
//! on a real Postgres, as the **NOBYPASSRLS** `momo_app` role.
//!
//! | 수용 | proof | test |
//! |---|---|---|
//! | VA1 · VA2 · VA6 · VA13 | the list read to the end is the picture and video part of what history carries; every id opens on the content route; a draft opens for its uploader and is not listed; the line is the closed key set and the attachment object is history's | `the_list_is_the_picture_and_video_part_of_history` |
//! | VA3 · VA8 · VA10 | the 1:1 leave floor drops the lines and the count below it; the other side is unchanged; a cursor forged below the floor reads nothing | `the_leave_floor_drops_lines_and_count_below_it` |
//! | VA4 | each of five refusals (not in the channel · left · no such channel · another workspace's channel · archived) is the content route's membership refusal, byte for byte; a path naming another workspace is its scope refusal | `a_workspace_member_outside_the_channel_…` · `a_member_who_left_…` · `a_channel_that_does_not_exist_…` · `another_workspaces_channel_id_…` · `an_archived_channel_…` · `a_path_naming_another_workspace_…` |
//! | VA5 (doors) | agent, developer, push-fetch, push-action and work-host credentials are each refused at their own door on the real router, and the list statement never runs (table locked) | `every_other_credential_is_refused_at_its_own_door_and_no_list_statement_runs` |
//! | VA5 (2nd layer) | the real door authenticates a developer token and both push tokens; the real handler refuses them by its own message; a person's session passes | `only_a_persons_app_session_reaches_the_list` |
//! | VA5 (tables) | no agent, developer or push table names the path (no database) | `no_narrow_door_names_the_list` |
//! | VA6 · VA8 · VA9 | `kind` and cursor are judged (400), `limit` is brought into range | `kind_and_cursor_are_judged_and_limit_is_brought_into_range` |
//! | VA7 | walking to the end with pages of 1, 7 and 100 loses and repeats nothing, newest first, also while messages arrive and one is deleted | `pages_walk_to_the_end_without_gap_or_overlap` |
//! | VA10 | the count stops at 5000 and says so, on the first page only | `the_count_stops_at_the_cap` |
//! | VA11 | the first page, a middle page and the count each read the new index in order (custom and generic plans, no sequential scan, no sort); a sparse conversation reads no more message rows than the page | `the_list_uses_the_new_index` |
//! | VA12 | every attachment bound by a send carries its message's seq; the first step fills the rows the previous release bound and leaves the old binding statement working | `a_send_writes_the_seq_and_the_first_step_keeps_the_old_statement_working` |
//! | VA14 | the list makes no archive call and writes nothing | `the_list_touches_no_archive_and_writes_nothing` |
//! | VA15 · VA16 | the budget answers 429 before the list runs and is its own; the switch off is a plain 404 | `the_budget_and_the_switch` |
//!
//! `#[ignore]` — needs a real Postgres (pgvector/pg18). Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test attachment_list_pg -- --ignored --test-threads=1
//! ```

use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use axum::body::Bytes;
use futures::StreamExt;
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_drive::{DriveArchive, DriveContent, DriveError, DriveFile, DriveUploadSession};
use momo_server::config::RateLimitConfig;
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

const TEST_JWT_SECRET: &str = "attachment-list-signing-secret";
const TEST_PASSWORD: &str = "attachment-list-test-password";
const LIST_PERSON_ONLY: &str = "the attachment list requires a person's app session";

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn momo_app_password() -> String {
    std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".to_string())
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("connect as superuser")
}

async fn momo_app_pool() -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    PgPoolOptions::new()
        .max_connections(8)
        .connect_with(options.username("momo_app").password(&momo_app_password()))
        .await
        .expect("connect as momo_app (run bootstrap_roles.sql first)")
}

fn resolve_psql() -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/opt/libpq/bin/psql",
        "/usr/local/opt/libpq/bin/psql",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    panic!("psql client not found on PATH or Homebrew libpq locations");
}

fn psql_file(url: &str, path: &std::path::Path) -> bool {
    Command::new(resolve_psql())
        .arg(url)
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(path)
        .status()
        .expect("spawn psql")
        .success()
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations");
    let path = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ));
    assert!(psql_file(&database_url(), &path), "bootstrap_roles.sql");
    *ready = true;
}

// ---------------------------------------------------------------------------
// an archive that serves four bytes for any file and counts every call
// ---------------------------------------------------------------------------

const FIXTURE_BYTES: &[u8] = b"oort";

#[derive(Debug, Default)]
struct CountingArchive {
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl DriveArchive for CountingArchive {
    async fn create_resumable_upload(
        &self,
        _channel_id: Uuid,
        _name: &str,
        _mime: &str,
        _size_bytes: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(DriveError::Unavailable)
    }

    async fn file_metadata(&self, _file_id: &str) -> Result<DriveFile, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(DriveError::Unavailable)
    }

    async fn file_content(
        &self,
        _file_id: &str,
        _max_bytes: i64,
    ) -> Result<DriveContent, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(DriveContent {
            mime: "application/octet-stream".to_string(),
            size_bytes: FIXTURE_BYTES.len() as i64,
            body: futures::stream::once(async { Ok(Bytes::from_static(FIXTURE_BYTES)) }).boxed(),
        })
    }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    base: String,
    http: reqwest::Client,
    archive_calls: Arc<AtomicUsize>,
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
}

impl World {
    async fn new() -> World {
        World::with(|state| state).await
    }

    async fn with(configure: impl FnOnce(AppState) -> AppState) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let archive = Arc::new(CountingArchive::default());
        let archive_calls = archive.calls.clone();
        let state = configure(
            AppState::new(
                app.clone(),
                TEST_JWT_SECRET.to_string(),
                "ws://127.0.0.1:8000/connection/websocket".to_string(),
            )
            .with_drive(archive),
        );
        let router = build_app(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address: SocketAddr = listener.local_addr().expect("address");
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        World {
            su,
            app,
            base: format!("http://{address}"),
            http: reqwest::Client::new(),
            archive_calls,
        }
    }

    async fn workspace(&self) -> Uuid {
        let workspace = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace)
            .bind(format!("list-{workspace}"))
            .execute(&self.su)
            .await
            .expect("seed workspace");
        workspace
    }

    async fn member_row(&self, workspace: Uuid, kind: &str) -> Uuid {
        let id = Uuid::new_v4();
        let handle = format!("m-{}", &id.simple().to_string()[..12]);
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, $4, $4)",
        )
        .bind(id)
        .bind(workspace)
        .bind(kind)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("seed member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, 'member')",
        )
        .bind(workspace)
        .bind(id)
        .execute(&self.su)
        .await
        .expect("seed workspace membership");
        id
    }

    async fn human(&self, workspace: Uuid) -> Person {
        let id = self.member_row(workspace, "human").await;
        let email = format!("{id}@attachment-list.test");
        sqlx::query(
            "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
             VALUES ($1, $2, $3, true, momo_password_hash($4))",
        )
        .bind(id)
        .bind(workspace)
        .bind(&email)
        .bind(TEST_PASSWORD)
        .execute(&self.su)
        .await
        .expect("seed human auth");
        let response = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({ "email": email, "password": TEST_PASSWORD, "workspace": workspace }))
            .send()
            .await
            .expect("login");
        assert_eq!(response.status(), 200, "seeded human logs in");
        let body: Value = response.json().await.expect("login body");
        let token = body["accessToken"].as_str().expect("token").to_string();
        Person { id, token }
    }

    async fn channel(&self, workspace: Uuid, kind: &str, members: &[Uuid]) -> Uuid {
        let channel = Uuid::new_v4();
        if kind == "dm" {
            sqlx::query(
                "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
                 VALUES ($1, $2, 'dm', $3, $4)",
            )
            .bind(channel)
            .bind(workspace)
            .bind(format!("t6185-{channel}"))
            .bind(members[0])
            .execute(&self.su)
            .await
            .expect("seed dm");
        } else {
            sqlx::query(
                "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
                 VALUES ($1, $2, $3::channel_kind, $4, '', $5)",
            )
            .bind(channel)
            .bind(workspace)
            .bind(kind)
            .bind(format!("ch-{}", &channel.simple().to_string()[..8]))
            .bind(members[0])
            .execute(&self.su)
            .await
            .expect("seed channel");
        }
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(channel)
        .bind(workspace)
        .execute(&self.su)
        .await
        .expect("seed channel_seq");
        for member in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            )
            .bind(workspace)
            .bind(channel)
            .bind(member)
            .execute(&self.su)
            .await
            .expect("seed membership");
        }
        channel
    }

    /// A finished upload no message carries yet, owned by `uploader`.
    async fn file(&self, ws: Uuid, ch: Uuid, uploader: Uuid, mime: &str, status: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO attachment (id, workspace_id, channel_id, uploader_member_id, \
                                     drive_file_id, name, mime, size_bytes, status) \
             VALUES ($1, $2, $3, $4, $5, 'file', $6, $7, $8)",
        )
        .bind(id)
        .bind(ws)
        .bind(ch)
        .bind(uploader)
        .bind((status != "failed").then(|| format!("fixture-{id}")))
        .bind(mime)
        .bind(FIXTURE_BYTES.len() as i64)
        .bind(status)
        .execute(&self.su)
        .await
        .expect("seed attachment");
        id
    }

    fn url(&self, path: String) -> String {
        format!("{}{path}", self.base)
    }

    /// A message through the real REST send, carrying `files`. Returns `(id, seq)`.
    async fn send(
        &self,
        who: &Person,
        ws: Uuid,
        ch: Uuid,
        files: &[Uuid],
        root: Option<Uuid>,
    ) -> (Uuid, i64) {
        let mut body =
            json!({ "clientMsgId": Uuid::new_v4(), "body": "사진", "attachmentIds": files });
        if let Some(root) = root {
            body["rootId"] = json!(root);
        }
        let response = self
            .http
            .post(self.url(format!("/v1/workspaces/{ws}/channels/{ch}/messages")))
            .bearer_auth(&who.token)
            .json(&body)
            .send()
            .await
            .expect("send");
        let status = response.status().as_u16();
        let body: Value = response.json().await.unwrap_or(json!({}));
        assert_eq!(status, 201, "send is 201: {body}");
        (
            Uuid::parse_str(body["id"].as_str().expect("id")).expect("uuid"),
            body["seq"].as_i64().expect("seq"),
        )
    }

    async fn get(&self, bearer: &str, path: String) -> (u16, Vec<u8>) {
        let response = self
            .http
            .get(self.url(path))
            .bearer_auth(bearer)
            .send()
            .await
            .expect("GET");
        let status = response.status().as_u16();
        (status, response.bytes().await.expect("body").to_vec())
    }

    async fn list_page(&self, who: &Person, ws: Uuid, ch: Uuid, query: &str) -> (u16, Value) {
        let (status, body) = self
            .get(
                &who.token,
                format!("/v1/workspaces/{ws}/channels/{ch}/attachments?{query}"),
            )
            .await;
        (status, serde_json::from_slice(&body).unwrap_or(json!({})))
    }

    /// Every line of the list, page by page, plus the first page's `(total, totalCapped)`.
    async fn list_all(
        &self,
        who: &Person,
        ws: Uuid,
        ch: Uuid,
        limit: i64,
    ) -> (Vec<Value>, Option<(i64, bool)>) {
        let mut lines = Vec::new();
        let mut cursor: Option<String> = None;
        let mut total = None;
        loop {
            let query = match &cursor {
                None => format!("kind=media&limit={limit}"),
                Some(cursor) => format!("kind=media&limit={limit}&cursor={cursor}"),
            };
            let (status, page) = self.list_page(who, ws, ch, &query).await;
            assert_eq!(status, 200, "list page: {page}");
            // the closed key set of a page: `nextCursor` is always there; the count only on the first
            let keys: BTreeSet<&str> = page
                .as_object()
                .expect("a page is an object")
                .keys()
                .map(String::as_str)
                .collect();
            let expected: BTreeSet<&str> = if cursor.is_none() {
                BTreeSet::from(["items", "nextCursor", "total", "totalCapped"])
            } else {
                BTreeSet::from(["items", "nextCursor"])
            };
            assert_eq!(keys, expected, "the keys of a page: {page}");
            if cursor.is_none() {
                total = Some((
                    page["total"].as_i64().expect("total on the first page"),
                    page["totalCapped"]
                        .as_bool()
                        .expect("totalCapped on the first page"),
                ));
            }
            lines.extend(page["items"].as_array().expect("items").iter().cloned());
            match page["nextCursor"].as_str() {
                Some(next) => cursor = Some(next.to_string()),
                None => {
                    assert_eq!(
                        page.get("nextCursor"),
                        Some(&Value::Null),
                        "nextCursor is present and null at the end"
                    );
                    break;
                }
            }
        }
        (lines, total)
    }

    /// Every attachment history carries, as `(attachment object, message seq)` by id.
    async fn history_attachments(
        &self,
        who: &Person,
        ws: Uuid,
        ch: Uuid,
    ) -> HashMap<String, (Value, i64)> {
        let mut found = HashMap::new();
        let mut before: Option<i64> = None;
        loop {
            let path = match before {
                None => format!("/v1/workspaces/{ws}/channels/{ch}/messages?limit=200"),
                Some(before) => {
                    format!("/v1/workspaces/{ws}/channels/{ch}/messages?limit=200&before={before}")
                }
            };
            let (status, body) = self.get(&who.token, path).await;
            assert_eq!(status, 200);
            let page: Value = serde_json::from_slice(&body).expect("history json");
            let messages = page["messages"].as_array().expect("messages");
            if messages.is_empty() {
                break;
            }
            for message in messages {
                for attachment in message["attachments"].as_array().into_iter().flatten() {
                    found.insert(
                        attachment["id"].as_str().expect("id").to_string(),
                        (attachment.clone(), message["seq"].as_i64().expect("seq")),
                    );
                }
            }
            match page["nextBefore"].as_i64() {
                Some(next) => before = Some(next),
                None => break,
            }
        }
        found
    }

    /// Messages and pictures written straight into the tables (bulk shapes the REST send would take
    /// minutes to build). Each message gets the next seq; each picture is bound with that seq, as the
    /// binding statement writes it. Returns the attachment ids, oldest first.
    async fn bulk(
        &self,
        ws: Uuid,
        ch: Uuid,
        author: Uuid,
        per_message: &[usize],
        mime: &str,
    ) -> Vec<Uuid> {
        let mut ids = Vec::new();
        for &count in per_message {
            let seq: i64 = sqlx::query_scalar(
                "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
            )
            .bind(ch)
            .fetch_one(&self.su)
            .await
            .expect("bump seq");
            let message: Uuid = sqlx::query_scalar(
                "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, body) \
                 VALUES ($1, $2, $3, 0, $4, 'bulk') RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(seq)
            .bind(author)
            .fetch_one(&self.su)
            .await
            .expect("bulk message");
            if count == 0 {
                continue;
            }
            let rows: Vec<Uuid> = sqlx::query_scalar(
                "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                         message_seq, drive_file_id, name, mime, size_bytes, status) \
                 SELECT $1, $2, $3, $4, $5, 'fixture-' || gen_random_uuid(), 'file', $6, 4, 'complete' \
                   FROM generate_series(1, $7) \
                 RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(author)
            .bind(message)
            .bind(seq)
            .bind(mime)
            .bind(count as i32)
            .fetch_all(&self.su)
            .await
            .expect("bulk attachments");
            ids.extend(rows);
        }
        ids
    }
}

fn ids_of(lines: &[Value]) -> Vec<String> {
    lines
        .iter()
        .map(|line| line["attachment"]["id"].as_str().expect("id").to_string())
        .collect()
}

fn is_listed_kind(mime: &str) -> bool {
    (mime.starts_with("image/") && !mime.starts_with("image/svg")) || mime.starts_with("video/")
}

// ---------------------------------------------------------------------------
// VA1 · VA2 · VA6 · VA12 · VA13 — the list against history and the content route
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_list_is_the_picture_and_video_part_of_history() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let bob = w.human(ws).await;
    let agent = w.member_row(ws, "agent").await;
    let ch = w.channel(ws, "public", &[alice.id, bob.id, agent]).await;
    let elsewhere = w.channel(ws, "public", &[alice.id, bob.id]).await;

    // carried by live messages: a photo, a video, a document, an SVG and a sound in one message,
    // a HEIC photo in a thread reply
    let photo = w.file(ws, ch, alice.id, "image/png", "complete").await;
    let video = w.file(ws, ch, alice.id, "video/webm", "complete").await;
    let pdf = w
        .file(ws, ch, alice.id, "application/pdf", "complete")
        .await;
    let svg = w.file(ws, ch, alice.id, "image/svg+xml", "complete").await;
    let sound = w.file(ws, ch, alice.id, "audio/mpeg", "complete").await;
    let (root, root_seq) = w
        .send(&alice, ws, ch, &[photo, video, pdf, svg, sound], None)
        .await;
    // a picture a live message carries but whose upload is not complete: only the completion
    // condition keeps it out (it is bound, sequenced, in this channel, and its message is live)
    let unfinished = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                 message_seq, drive_file_id, name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, $5, 'fixture-unfinished', 'file', 'image/png', 4, 'pending') \
         RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(alice.id)
    .bind(root)
    .bind(root_seq)
    .fetch_one(&w.su)
    .await
    .expect("seed a bound unfinished picture");
    let heic = w.file(ws, ch, bob.id, "image/heic", "complete").await;
    let (_reply, _) = w.send(&bob, ws, ch, &[heic], Some(root)).await;
    // an agent's picture: an agent-authored message carrying it (the list does not ask who wrote it)
    let agent_picture = w.bulk(ws, ch, agent, &[1], "image/jpeg").await[0];
    // a photo whose message is then deleted
    let gone = w.file(ws, ch, alice.id, "image/jpeg", "complete").await;
    let (gone_message, _) = w.send(&alice, ws, ch, &[gone], None).await;
    sqlx::query("UPDATE message SET state = 'deleted', deleted_at = now() WHERE id = $1")
        .bind(gone_message)
        .execute(&w.su)
        .await
        .expect("delete");
    // nothing carries these: a draft (also what a scheduled message holds), one still uploading,
    // one that failed; and a photo of another conversation
    let draft = w.file(ws, ch, alice.id, "image/png", "complete").await;
    let _uploading = w.file(ws, ch, alice.id, "image/png", "pending").await;
    let _failed = w.file(ws, ch, alice.id, "image/png", "failed").await;
    let other = w
        .file(ws, elsewhere, alice.id, "image/png", "complete")
        .await;
    w.send(&alice, ws, elsewhere, &[other], None).await;

    for reader in [&alice, &bob] {
        let (lines, total) = w.list_all(reader, ws, ch, 2).await;
        let listed: BTreeSet<String> = ids_of(&lines).into_iter().collect();
        let history = w.history_attachments(reader, ws, ch).await;
        let expected: BTreeSet<String> = history
            .iter()
            .filter(|(_, (attachment, _))| is_listed_kind(attachment["mime"].as_str().unwrap()))
            .map(|(id, _)| id.clone())
            .collect();
        assert_eq!(
            listed, expected,
            "the list is the picture and video part of history"
        );
        assert_eq!(
            listed,
            [photo, video, heic, agent_picture]
                .iter()
                .map(Uuid::to_string)
                .collect::<BTreeSet<_>>(),
            "exactly the live pictures and videos of this conversation"
        );
        assert_eq!(
            total,
            Some((4, false)),
            "the count is the lines read to the end"
        );
        assert!(
            !listed.contains(&unfinished.to_string()),
            "a bound picture whose upload is not complete is not listed"
        );

        for line in &lines {
            // VA13: the closed key set, and the attachment object is history's, value for value
            let keys: BTreeSet<&str> = line
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            assert_eq!(keys, BTreeSet::from(["attachment", "message"]), "{line}");
            let message_keys: BTreeSet<&str> = line["message"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            let id = line["attachment"]["id"].as_str().unwrap();
            // exactly these keys: a message of the channel's own line has no `rootId`, a thread
            // reply has it
            let mut expected_keys = BTreeSet::from(["id", "seq", "authorMemberId", "createdAtMs"]);
            if id == heic.to_string() {
                expected_keys.insert("rootId");
            }
            assert_eq!(message_keys, expected_keys, "{line}");
            let (in_history, seq) = &history[id];
            assert_eq!(
                &line["attachment"], in_history,
                "the attachment object is history's"
            );
            assert_eq!(
                line["message"]["seq"].as_i64(),
                Some(*seq),
                "the seq is the message's"
            );
            // VA2: every listed id opens
            let (status, _) = w
                .get(
                    &reader.token,
                    format!("/v1/workspaces/{ws}/channels/{ch}/attachments/{id}/content"),
                )
                .await;
            assert_eq!(
                status, 200,
                "a listed attachment opens on the content route"
            );
        }
        let heic_line = lines
            .iter()
            .find(|line| line["attachment"]["id"] == json!(heic.to_string()))
            .unwrap();
        assert_eq!(
            heic_line["message"]["rootId"],
            json!(root.to_string()),
            "a reply says its root"
        );
    }
    // the draft opens for its uploader and is still not listed
    let (status, _) = w
        .get(
            &alice.token,
            format!("/v1/workspaces/{ws}/channels/{ch}/attachments/{draft}/content"),
        )
        .await;
    assert_eq!(status, 200, "the uploader's draft opens for her");

    // VA12 (the human send): every attachment a send bound carries that message's seq
    let unsequenced: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment a JOIN message m ON m.id = a.message_id \
          WHERE a.workspace_id = $1 AND a.message_seq IS DISTINCT FROM m.seq",
    )
    .bind(ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        unsequenced, 0,
        "every bound attachment carries its message's seq"
    );
}

// ---------------------------------------------------------------------------
// VA3 · VA8 · VA10 — the 1:1 leave floor
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_leave_floor_drops_lines_and_count_below_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let bob = w.human(ws).await;
    let dm = w.channel(ws, "dm", &[alice.id, bob.id]).await;
    let mut before = Vec::new();
    let mut last_seq = 0;
    for _ in 0..3 {
        let photo = w.file(ws, dm, alice.id, "image/png", "complete").await;
        let (_, seq) = w.send(&alice, ws, dm, &[photo], None).await;
        before.push(photo);
        last_seq = seq;
    }
    let (status, body) = w.list_page(&bob, ws, dm, "kind=media").await;
    assert_eq!(
        (status, body["total"].as_i64()),
        (200, Some(3)),
        "control before leaving: {body}"
    );

    let response = w
        .http
        .put(w.url(format!("/v1/workspaces/{ws}/channels/{dm}/dm-leave")))
        .bearer_auth(&bob.token)
        .json(&json!({ "seenSeq": last_seq }))
        .send()
        .await
        .expect("leave");
    assert!(
        response.status().is_success(),
        "leave: {}",
        response.status()
    );
    let after = w.file(ws, dm, alice.id, "image/png", "complete").await;
    let after_doc = w
        .file(ws, dm, alice.id, "application/pdf", "complete")
        .await;
    w.send(&alice, ws, dm, &[after, after_doc], None).await;

    let (lines, total) = w.list_all(&bob, ws, dm, 2).await;
    assert_eq!(
        ids_of(&lines),
        vec![after.to_string()],
        "the leaver sees only what came after"
    );
    assert_eq!(total, Some((1, false)), "and the count shrinks with it");
    // the person with a floor: the list is the picture and video part of **their** history, id for
    // id (history is short of what came before the floor, so the set is not the other side's), and
    // every listed id opens for them on the content route
    let history = w.history_attachments(&bob, ws, dm).await;
    assert!(
        history.contains_key(&after_doc.to_string()),
        "the control: the leaver's history carries the document, which the list leaves out"
    );
    let expected: BTreeSet<String> = history
        .iter()
        .filter(|(_, (attachment, _))| is_listed_kind(attachment["mime"].as_str().unwrap()))
        .map(|(id, _)| id.clone())
        .collect();
    assert_eq!(
        ids_of(&lines).into_iter().collect::<BTreeSet<_>>(),
        expected,
        "the list is the picture and video part of the floored person's history"
    );
    for id in &expected {
        let (status, _) = w
            .get(
                &bob.token,
                format!("/v1/workspaces/{ws}/channels/{dm}/attachments/{id}/content"),
            )
            .await;
        assert_eq!(status, 200, "a listed id opens for the person with a floor");
    }
    for old in &before {
        assert!(
            !history.contains_key(&old.to_string()),
            "history itself stops at the floor"
        );
    }
    let (lines, total) = w.list_all(&alice, ws, dm, 2).await;
    assert_eq!(lines.len(), 4, "the other side is unchanged");
    assert_eq!(total, Some((4, false)));

    // a cursor forged to point just above the floor reads nothing below it
    let forged = base64_url(&format!("v1|{dm}|media|{}|{}", last_seq + 1, Uuid::nil()));
    let (status, page) = w
        .list_page(&bob, ws, dm, &format!("kind=media&cursor={forged}"))
        .await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(
        page["items"],
        json!([]),
        "a made-up place does not reach below the floor"
    );
}

fn base64_url(text: &str) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text.as_bytes())
}

// ---------------------------------------------------------------------------
// VA4 — who is refused, and how
// ---------------------------------------------------------------------------

/// One conversation and the five ways of not being let into it, built per test so each refusal is its
/// own test with its own failure point (the issue asks for case-by-case proofs).
struct RefusalRig {
    w: World,
    ws: Uuid,
    owner: Person,
    outsider: Person,
    leaver: Person,
    ch: Uuid,
    archived: Uuid,
    other_ws: Uuid,
    foreign: Uuid,
}

async fn refusal_rig() -> RefusalRig {
    let w = World::new().await;
    let ws = w.workspace().await;
    let owner = w.human(ws).await;
    let outsider = w.human(ws).await;
    let leaver = w.human(ws).await;
    let ch = w.channel(ws, "public", &[owner.id, leaver.id]).await;
    let photo = w.file(ws, ch, owner.id, "image/png", "complete").await;
    w.send(&owner, ws, ch, &[photo], None).await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(leaver.id)
        .execute(&w.su)
        .await
        .unwrap();
    let archived = w.channel(ws, "public", &[owner.id]).await;
    let archived_photo = w
        .file(ws, archived, owner.id, "image/png", "complete")
        .await;
    w.send(&owner, ws, archived, &[archived_photo], None).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(archived)
        .execute(&w.su)
        .await
        .unwrap();
    let other_ws = w.workspace().await;
    let stranger = w.human(other_ws).await;
    let foreign = w.channel(other_ws, "public", &[stranger.id]).await;
    RefusalRig {
        w,
        ws,
        owner,
        outsider,
        leaver,
        ch,
        archived,
        other_ws,
        foreign,
    }
}

impl RefusalRig {
    /// The list's answer and the content route's answer for the same reader and channel — status and
    /// body bytes of each.
    async fn both(&self, who: &Person, ch: Uuid) -> ((u16, Vec<u8>), (u16, Vec<u8>)) {
        let ws = self.ws;
        let list = self
            .w
            .get(
                &who.token,
                format!("/v1/workspaces/{ws}/channels/{ch}/attachments?kind=media"),
            )
            .await;
        let content = self
            .w
            .get(
                &who.token,
                format!(
                    "/v1/workspaces/{ws}/channels/{ch}/attachments/{}/content",
                    Uuid::new_v4()
                ),
            )
            .await;
        (list, content)
    }

    /// The case is refused, and it is the content route's membership refusal byte for byte; the
    /// control reads the same conversation as its member.
    async fn assert_refused(&self, who: &Person, ch: Uuid) {
        let (list, content) = self.both(who, ch).await;
        assert_eq!(list.0, 403, "{}", String::from_utf8_lossy(&list.1));
        assert!(
            String::from_utf8_lossy(&list.1).contains("active channel membership required"),
            "the membership refusal: {}",
            String::from_utf8_lossy(&list.1)
        );
        assert_eq!(
            list, content,
            "the content route's membership refusal, byte for byte"
        );
        let (status, page) = self
            .w
            .list_page(&self.owner, self.ws, self.ch, "kind=media")
            .await;
        assert_eq!(
            (status, page["total"].as_i64()),
            (200, Some(1)),
            "control: a member reads the same conversation: {page}"
        );
    }
}

// the five refusals, one test each (VA4)

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_workspace_member_outside_the_channel_is_refused_as_the_content_route_refuses() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    rig.assert_refused(&rig.outsider, rig.ch).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_member_who_left_is_refused_as_the_content_route_refuses() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    rig.assert_refused(&rig.leaver, rig.ch).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_channel_that_does_not_exist_is_refused_as_the_content_route_refuses() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    rig.assert_refused(&rig.owner, Uuid::new_v4()).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn another_workspaces_channel_id_is_refused_as_the_content_route_refuses() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    rig.assert_refused(&rig.owner, rig.foreign).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn an_archived_channel_is_refused_as_the_content_route_refuses() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    rig.assert_refused(&rig.owner, rig.archived).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_path_naming_another_workspace_is_the_attachment_routes_scope_refusal() {
    let _guard = test_lock().await;
    let rig = refusal_rig().await;
    let (other_ws, foreign) = (rig.other_ws, rig.foreign);
    let list = rig
        .w
        .get(
            &rig.owner.token,
            format!("/v1/workspaces/{other_ws}/channels/{foreign}/attachments?kind=media"),
        )
        .await;
    let content = rig
        .w
        .get(
            &rig.owner.token,
            format!(
                "/v1/workspaces/{other_ws}/channels/{foreign}/attachments/{}/content",
                Uuid::new_v4()
            ),
        )
        .await;
    assert_eq!(list.0, 403, "{}", String::from_utf8_lossy(&list.1));
    assert!(
        String::from_utf8_lossy(&list.1).contains("workspace scope mismatch"),
        "{}",
        String::from_utf8_lossy(&list.1)
    );
    assert_eq!(
        list, content,
        "the workspace scope refusal is the content route's"
    );
}

// ---------------------------------------------------------------------------
// VA5 — a person's app session only
// ---------------------------------------------------------------------------

/// A work host (registered through the real route by an owner) and the key it signs with.
async fn register_work_host(w: &World, owner: &Person, ws: Uuid) -> (Uuid, [u8; 32]) {
    use base64::Engine as _;
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let response = w
        .http
        .post(w.url(format!("/v1/workspaces/{ws}/work-hosts")))
        .bearer_auth(&owner.token)
        .json(&json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "attachment-list host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        }))
        .send()
        .await
        .expect("register work host");
    assert_eq!(response.status(), 201, "the host is registered");
    let body: Value = response.json().await.expect("host body");
    let id = Uuid::parse_str(body["workHost"]["id"].as_str().expect("workHost.id")).unwrap();
    (id, seed)
}

/// A signed (v2) GET with no body, exactly as a work daemon sends one.
async fn signed_get(w: &World, seed: &[u8; 32], ws: Uuid, host: Uuid, path: &str) -> (u16, String) {
    let digest = momo_wire::signing::sha256_hex(b"");
    let request_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    let payload =
        momo_wire::signing::request_payload("GET", path, ws, host, sent_at_ms, &digest, request_id);
    let signature = momo_wire::signing::sign_base64(seed, &payload).expect("sign");
    let response = w
        .http
        .get(w.url(path.to_string()))
        .header("Authorization", format!("MomoHost {host}"))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", signature)
        .header("X-Momo-Work-Host-Request-ID", request_id.to_string())
        .send()
        .await
        .expect("signed host request");
    let status = response.status().as_u16();
    (status, response.text().await.unwrap_or_default())
}

/// A real agent member with a real agent bearer.
async fn agent_with_bearer(w: &World, ws: Uuid) -> String {
    let agent = w.member_row(ws, "agent").await;
    let token = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, \
                            scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'attachment-list-test')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&token)
    .execute(&w.su)
    .await
    .expect("seed agent bearer");
    token
}

/// A real developer token (a card with every developer scope) held by an owner.
async fn developer_token(w: &World, ws: Uuid, owner: Uuid) -> String {
    use momo_auth::dev_token::{
        issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
    };
    let card = NewDevCard {
        label: "attachment-list".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|scope| scope.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    momo_db::with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, ws, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("the issuing transaction")
    .expect("a card is issuable to an owner")
    .secret
}

/// The narrow tokens a person's session mints for the lock screen and the browser extension.
async fn mint_push_token(w: &World, person: &Person, route: &str) -> String {
    let response = w
        .http
        .post(w.url(format!("/v1/auth/{route}")))
        .bearer_auth(&person.token)
        .send()
        .await
        .expect("mint");
    assert_eq!(response.status(), 200, "a live session can mint {route}");
    let body: Value = response.json().await.expect("mint body");
    body["token"].as_str().expect("token").to_string()
}

/// VA5, the first layer, on the real router: each credential that is not a person's app session is
/// sent to the list by its own door and is refused **by that door** — never by the list's own
/// message — and the list's statement never runs. "Never runs" is measured, not argued: with the
/// `attachment` table locked in another connection, a person's list waits (the control), while every
/// refusal below comes back at once. The developer token's door is also swept over every mounted
/// route by `dev_token_door_conformance_pg`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn every_other_credential_is_refused_at_its_own_door_and_no_list_statement_runs() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    let ch = w.channel(ws, "public", &[alice.id]).await;
    let photo = w.file(ws, ch, alice.id, "image/png", "complete").await;
    w.send(&alice, ws, ch, &[photo], None).await;

    let agent = agent_with_bearer(&w, ws).await;
    let developer = developer_token(&w, ws, alice.id).await;
    let push_fetch = mint_push_token(&w, &alice, "push-fetch-token").await;
    let push_action = mint_push_token(&w, &alice, "push-action-token").await;
    let (host, seed) = register_work_host(&w, &alice, ws).await;
    let path = format!("/v1/workspaces/{ws}/channels/{ch}/attachments");

    // the controls: the signature is valid (a signed request to a path the host door allows is
    // answered), and a person's session reads the list
    let (status, body) = signed_get(
        &w,
        &seed,
        ws,
        host,
        &format!("/v1/workspaces/{ws}/work-hosts/{host}/pending-controls"),
    )
    .await;
    assert_eq!(status, 200, "the host's signature is good: {body}");
    let (status, page) = w.list_page(&alice, ws, ch, "kind=media").await;
    assert_eq!((status, page["total"].as_i64()), (200, Some(1)), "{page}");

    // lock the table the list reads; a person's list now waits
    let mut lock = w.su.begin().await.unwrap();
    sqlx::query("LOCK TABLE attachment IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let waiting = tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        w.get(&alice.token, format!("{path}?kind=media")),
    )
    .await;
    assert!(
        waiting.is_err(),
        "the lock holds the list's statement (the guard can fail)"
    );

    let within = std::time::Duration::from_secs(10);
    let mut answers: Vec<(&str, u16, String)> = Vec::new();
    for (name, bearer) in [
        ("agent bearer", &agent),
        ("developer token", &developer),
        ("push-fetch token", &push_fetch),
        ("push-action token", &push_action),
    ] {
        let (status, body) =
            tokio::time::timeout(within, w.get(bearer, format!("{path}?kind=media")))
                .await
                .unwrap_or_else(|_| panic!("{name}: answered at once, no list statement ran"));
        answers.push((name, status, String::from_utf8_lossy(&body).into_owned()));
    }
    let (status, body) = tokio::time::timeout(within, signed_get(&w, &seed, ws, host, &path))
        .await
        .expect("the work host: answered at once, no list statement ran");
    answers.push(("work host", status, body));
    lock.rollback().await.unwrap();

    let expected = [
        (
            "agent bearer",
            403,
            "agent bearer is not allowed for this route",
        ),
        (
            "developer token",
            403,
            "developer token is not allowed for this route",
        ),
        (
            "push-fetch token",
            403,
            "push-fetch token is not allowed for this route",
        ),
        (
            "push-action token",
            403,
            "push-action token is not allowed for this route",
        ),
        ("work host", 401, "invalid work host request signature"),
    ];
    assert_eq!(answers.len(), expected.len());
    for ((name, status, body), (want_name, want_status, want_message)) in
        answers.iter().zip(expected)
    {
        assert_eq!(*name, want_name);
        assert_eq!(*status, want_status, "{name}: {body}");
        assert!(
            body.contains(want_message),
            "{name} is refused by its own door's message: {body}"
        );
        assert!(
            !body.contains(LIST_PERSON_ONLY),
            "{name} is refused by its own door, not by the list's second layer: {body}"
        );
    }
    // after the lock is gone the same person reads again
    let (status, page) = w.list_page(&alice, ws, ch, "kind=media").await;
    assert_eq!((status, page["total"].as_i64()), (200, Some(1)), "{page}");
}

/// VA5, the second layer, on the credentials' **real authentication results**: the real door
/// (`require_principal`) authenticates a developer token and both push tokens — the doors' own tables
/// let them through on a route of theirs — and the real list handler is mounted there. What reaches
/// the handler is what authentication made: each of those is a human principal, so only the app
/// session marker tells them from a person. They are refused by the handler's own message, and the
/// person's session on the same mount is not.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn only_a_persons_app_session_reaches_the_list() {
    use momo_server::routes::attachments;

    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    let ch = w.channel(ws, "public", &[alice.id]).await;
    let photo = w.file(ws, ch, alice.id, "image/png", "complete").await;
    w.send(&alice, ws, ch, &[photo], None).await;
    let developer = developer_token(&w, ws, alice.id).await;
    let push_fetch = mint_push_token(&w, &alice, "push-fetch-token").await;
    let push_action = mint_push_token(&w, &alice, "push-action-token").await;

    // the real handler behind the real door, on two routes the narrow doors' tables open
    let state = AppState::new(
        w.app.clone(),
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let router = axum::Router::new()
        .route(
            "/v1/workspaces/{ws}/channels/{ch}/messages",
            axum::routing::get(attachments::list),
        )
        .route(
            "/v1/workspaces/{ws}/approvals/{ch}/decision",
            axum::routing::post(attachments::list),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            momo_server::auth::require_principal,
        ))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    let read = format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages?kind=media");
    let decision = format!("{base}/v1/workspaces/{ws}/approvals/{ch}/decision?kind=media");
    let send = |request: reqwest::RequestBuilder, bearer: String| async move {
        let response = request.bearer_auth(bearer).send().await.expect("request");
        let status = response.status().as_u16();
        (status, response.text().await.unwrap_or_default())
    };

    let (status, body) = send(w.http.get(&read), alice.token.clone()).await;
    assert_eq!(status, 200, "the control, a person's app session: {body}");
    assert!(body.contains(&photo.to_string()), "{body}");
    for (name, request, bearer) in [
        ("developer token", w.http.get(&read), developer),
        ("push-fetch token", w.http.get(&read), push_fetch),
        ("push-action token", w.http.post(&decision), push_action),
    ] {
        let (status, body) = send(request, bearer).await;
        assert_eq!(status, 403, "{name}: {body}");
        assert!(
            body.contains(LIST_PERSON_ONLY),
            "{name} is refused by the handler's own message: {body}"
        );
    }
}

/// The first layer: no narrow door's closed table names the path, so each refuses it before the
/// handler. (The work host's signed-path list is crate-private; it is an allow list with no
/// attachment path either — ADR-0151 증보 11 VF11.)
#[test]
fn no_narrow_door_names_the_list() {
    let ws = Uuid::new_v4();
    let path = format!(
        "/v1/workspaces/{ws}/channels/{}/attachments",
        Uuid::new_v4()
    );
    assert_eq!(
        momo_auth::required_agent_scope("GET", &path),
        None,
        "agent bearer"
    );
    assert!(
        !momo_auth::push_fetch_route_allowed("GET", &path, ws),
        "push fetch token"
    );
    for method in ["GET", "POST"] {
        assert!(
            !momo_auth::push_action_route_allowed(method, &path, ws),
            "push action token"
        );
    }
    assert_eq!(
        momo_server::dev_access::dev_route_scope(
            "GET",
            Some("/v1/workspaces/{ws}/channels/{ch}/attachments"),
            &path,
            ws,
        ),
        None,
        "developer token"
    );
}

// ---------------------------------------------------------------------------
// VA6 · VA8 · VA9 — the request's values
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn kind_and_cursor_are_judged_and_limit_is_brought_into_range() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let ch = w.channel(ws, "public", &[alice.id]).await;
    let other = w.channel(ws, "public", &[alice.id]).await;
    w.bulk(ws, ch, alice.id, &[20, 20, 20, 20, 20, 20], "image/png")
        .await;
    w.bulk(ws, other, alice.id, &[3], "image/png").await;

    for query in ["", "kind=", "kind=file", "kind=MEDIA", "kind=photo"] {
        let (status, body) = w.list_page(&alice, ws, ch, query).await;
        assert_eq!(status, 400, "{query:?}: {body}");
    }
    let (_, first) = w.list_page(&alice, ws, other, "kind=media&limit=1").await;
    let other_cursor = first["nextCursor"]
        .as_str()
        .expect("a next page")
        .to_string();
    let (_, mine) = w.list_page(&alice, ws, ch, "kind=media&limit=1").await;
    let mine_cursor = mine["nextCursor"].as_str().unwrap().to_string();
    let decoded = String::from_utf8({
        use base64::Engine as _;
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&mine_cursor)
            .unwrap()
    })
    .unwrap();
    let other_kind = base64_url(&decoded.replace("|media|", "|file|"));
    for cursor in [
        "%%%",
        "bm90LWEtY3Vyc29y",
        other_cursor.as_str(),
        other_kind.as_str(),
    ] {
        let (status, body) = w
            .list_page(&alice, ws, ch, &format!("kind=media&cursor={cursor}"))
            .await;
        assert_eq!(status, 400, "cursor {cursor:?}: {body}");
    }
    let (status, _) = w
        .list_page(&alice, ws, ch, &format!("kind=media&cursor={mine_cursor}"))
        .await;
    assert_eq!(status, 200, "the control: this channel's own cursor");

    for (limit, lines) in [("0", 1), ("-3", 1), ("101", 100), ("abc", 60), ("7", 7)] {
        let (status, page) = w
            .list_page(&alice, ws, ch, &format!("kind=media&limit={limit}"))
            .await;
        assert_eq!(status, 200, "limit {limit}: {page}");
        assert_eq!(
            page["items"].as_array().unwrap().len(),
            lines,
            "limit {limit}"
        );
    }
    let (_, page) = w.list_page(&alice, ws, ch, "kind=media").await;
    assert_eq!(
        page["items"].as_array().unwrap().len(),
        60,
        "no limit is the default page"
    );
}

// ---------------------------------------------------------------------------
// VA7 — paging
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn pages_walk_to_the_end_without_gap_or_overlap() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let ch = w.channel(ws, "public", &[alice.id]).await;
    // 35 lines: a twenty-picture message in the middle, so a page boundary falls inside it
    let ids = w
        .bulk(ws, ch, alice.id, &[3, 0, 20, 5, 7], "image/png")
        .await;
    let mut expected: Vec<(i64, Uuid)> = Vec::new();
    for id in &ids {
        let seq: i64 = sqlx::query_scalar("SELECT message_seq FROM attachment WHERE id = $1")
            .bind(id)
            .fetch_one(&w.su)
            .await
            .unwrap();
        expected.push((seq, *id));
    }
    expected.sort_by(|a, b| b.cmp(a));
    let expected: Vec<String> = expected.iter().map(|(_, id)| id.to_string()).collect();
    for limit in [1, 7, 100, 5] {
        let (lines, total) = w.list_all(&alice, ws, ch, limit).await;
        assert_eq!(
            ids_of(&lines),
            expected,
            "limit {limit}: all, once, (seq, id) descending"
        );
        assert_eq!(total, Some((35, false)));
    }

    // read while a new message arrives and an unread one is deleted: no repeat, the deleted is gone
    let (_, first) = w.list_page(&alice, ws, ch, "kind=media&limit=10").await;
    let mut seen = ids_of(first["items"].as_array().unwrap());
    let doomed: Uuid = sqlx::query_scalar("SELECT message_id FROM attachment WHERE id = $1")
        .bind(Uuid::parse_str(&expected[30]).unwrap())
        .fetch_one(&w.su)
        .await
        .unwrap();
    sqlx::query("UPDATE message SET state = 'deleted', deleted_at = now() WHERE id = $1")
        .bind(doomed)
        .execute(&w.su)
        .await
        .unwrap();
    let late = w.bulk(ws, ch, alice.id, &[2], "image/png").await;
    let mut cursor = first["nextCursor"].as_str().map(str::to_string);
    while let Some(next) = cursor {
        let (_, page) = w
            .list_page(
                &alice,
                ws,
                ch,
                &format!("kind=media&limit=10&cursor={next}"),
            )
            .await;
        seen.extend(ids_of(page["items"].as_array().unwrap()));
        cursor = page["nextCursor"].as_str().map(str::to_string);
    }
    let unique: BTreeSet<&String> = seen.iter().collect();
    assert_eq!(unique.len(), seen.len(), "no line twice");
    assert!(
        late.iter().all(|id| !seen.contains(&id.to_string())),
        "a later message does not push into the walk"
    );
    let doomed_lines: Vec<String> =
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM attachment WHERE message_id = $1")
            .bind(doomed)
            .fetch_all(&w.su)
            .await
            .unwrap()
            .into_iter()
            .map(|id| id.to_string())
            .collect();
    assert!(
        doomed_lines.iter().all(|id| !seen.contains(id)),
        "a deleted message's lines are gone from later pages"
    );
}

// ---------------------------------------------------------------------------
// VA10 — the cap
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_count_stops_at_the_cap() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let ch = w.channel(ws, "public", &[alice.id]).await;
    let mut shape = vec![20; 250];
    shape.push(1);
    w.bulk(ws, ch, alice.id, &shape, "image/png").await;
    let (status, page) = w.list_page(&alice, ws, ch, "kind=media&limit=1").await;
    assert_eq!(status, 200);
    assert_eq!(
        (page["total"].as_i64(), page["totalCapped"].as_bool()),
        (Some(5000), Some(true)),
        "5001 lines: 5000 and capped"
    );
    let next = page["nextCursor"].as_str().unwrap();
    let (_, second) = w
        .list_page(&alice, ws, ch, &format!("kind=media&limit=1&cursor={next}"))
        .await;
    assert!(
        second.get("total").is_none() && second.get("totalCapped").is_none(),
        "{second}"
    );
}

// ---------------------------------------------------------------------------
// VA11 — the plan, measured on the real statements
// ---------------------------------------------------------------------------

/// `(seq_scan, idx_scan, idx_tup_fetch)` of a table, and `idx_scan` of the new index.
async fn table_stats(su: &PgPool, table: &str) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT seq_scan, coalesce(idx_scan, 0), coalesce(idx_tup_fetch, 0) \
           FROM pg_stat_user_tables WHERE relname = $1",
    )
    .bind(table)
    .fetch_one(su)
    .await
    .expect("table stats")
}

async fn index_scans(su: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT idx_scan FROM pg_stat_user_indexes WHERE indexrelname = 'attachment_channel_media_seq_idx'",
    )
    .fetch_one(su)
    .await
    .expect("index stats")
}

/// The server's statements, as they ran: the cumulative statistics of the tables and of the new index
/// before and after one first page (page + count) and one middle page. An idle backend reports its
/// counters within ten seconds, so each read waits a little longer than that.
async fn measured(w: &World, run: impl std::future::Future<Output = ()>) -> [(i64, i64, i64); 2] {
    async fn snapshot(su: &PgPool) -> ((i64, i64, i64), (i64, i64, i64), i64) {
        tokio::time::sleep(std::time::Duration::from_millis(11_000)).await;
        (
            table_stats(su, "attachment").await,
            table_stats(su, "message").await,
            index_scans(su).await,
        )
    }
    let (a0, m0, i0) = snapshot(&w.su).await;
    run.await;
    let (a1, m1, i1) = snapshot(&w.su).await;
    assert!(i1 > i0, "the new index was used ({i0} -> {i1})");
    [
        (a1.0 - a0.0, a1.1 - a0.1, a1.2 - a0.2),
        (m1.0 - m0.0, m1.1 - m0.1, m1.2 - m0.2),
    ]
}

/// One node of an `EXPLAIN (FORMAT JSON)` plan: its type, the relation and the index it reads.
#[derive(Debug)]
struct PlanNode {
    kind: String,
    relation: Option<String>,
    index: Option<String>,
}

fn plan_nodes(node: &Value, out: &mut Vec<PlanNode>) {
    let text = |key: &str| node[key].as_str().map(str::to_string);
    out.push(PlanNode {
        kind: text("Node Type").unwrap_or_default(),
        relation: text("Relation Name"),
        index: text("Index Name"),
    });
    for child in node["Plans"].as_array().into_iter().flatten() {
        plan_nodes(child, out);
    }
}

/// Which of the list's three statements to plan.
enum Statement {
    FirstPage,
    MiddlePage(i64),
    Count,
}

/// The plan of the statement the server really runs ([`momo_messaging::channel_media_list_sql`] /
/// [`momo_messaging::channel_media_count_sql`]), as the non-bypass `momo_app` role in a read-only
/// snapshot with the workspace and the requester bound as the server binds them. `generic` plans it
/// the way a long-lived prepared statement is planned (parameters unknown); otherwise with the
/// parameters known.
async fn plan_of(
    w: &World,
    ws: Uuid,
    requester: Uuid,
    channel: Uuid,
    statement: &Statement,
    generic: bool,
) -> Vec<PlanNode> {
    let (sql, types, args) = match statement {
        Statement::FirstPage => (
            momo_messaging::channel_media_list_sql(false),
            "uuid, bigint",
            format!("'{channel}', 61"),
        ),
        Statement::MiddlePage(seq) => (
            momo_messaging::channel_media_list_sql(true),
            "uuid, bigint, bigint, uuid",
            format!("'{channel}', 61, {seq}, '{}'", Uuid::max()),
        ),
        Statement::Count => (
            momo_messaging::channel_media_count_sql(),
            "uuid, bigint",
            format!("'{channel}', 5001"),
        ),
    };
    let mut tx = w.app.begin().await.expect("begin");
    momo_messaging::begin_preview_snapshot(&mut tx)
        .await
        .expect("snapshot");
    sqlx::query(
        "SELECT set_config('app.workspace_id', $1, true), \
                set_config('app.agent_member_id', '', true), \
                set_config('app.requester_member_id', $2, true)",
    )
    .bind(ws.to_string())
    .bind(requester.to_string())
    .execute(&mut *tx)
    .await
    .expect("bind the tenant");
    // as the list route does, right before its statements
    momo_messaging::keep_media_list_off_sequential_scans_in_tx(&mut tx)
        .await
        .expect("no sequential scans");
    sqlx::query(&format!(
        "SET LOCAL plan_cache_mode = {}",
        if generic {
            "force_generic_plan"
        } else {
            "force_custom_plan"
        }
    ))
    .execute(&mut *tx)
    .await
    .expect("plan mode");
    sqlx::query(&format!("PREPARE list_plan({types}) AS {sql}"))
        .execute(&mut *tx)
        .await
        .expect("prepare");
    let plan: Value =
        sqlx::query_scalar(&format!("EXPLAIN (FORMAT JSON) EXECUTE list_plan({args})"))
            .fetch_one(&mut *tx)
            .await
            .expect("explain");
    // a prepared statement outlives the transaction on its connection
    sqlx::query("DEALLOCATE list_plan")
        .execute(&mut *tx)
        .await
        .expect("deallocate");
    tx.rollback().await.expect("rollback");
    let mut nodes = Vec::new();
    plan_nodes(&plan[0]["Plan"], &mut nodes);
    nodes
}

/// The statement reads the new partial index: that index is in the plan and neither `attachment` nor
/// `message` is read by a sequential scan. A page (`in_order`) also has no sort — the index gives its
/// order, so only the page's rows are read. The count does not ask that: when the planner expects the
/// channel to be small it may bitmap-scan its rows and sort them, which still reads the new index.
fn assert_reads_the_new_index(name: &str, nodes: &[PlanNode], in_order: bool) {
    assert!(
        nodes
            .iter()
            .any(|node| node.index.as_deref() == Some("attachment_channel_media_seq_idx")),
        "{name}: reads the new index: {nodes:?}"
    );
    for node in nodes {
        assert!(
            !(node.kind == "Seq Scan"
                && matches!(node.relation.as_deref(), Some("attachment" | "message"))),
            "{name}: no sequential scan of {:?}: {nodes:?}",
            node.relation
        );
        assert!(
            !(in_order && node.kind.contains("Sort")),
            "{name}: no sort ({}): {nodes:?}",
            node.kind
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_list_uses_the_new_index() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let bob = w.human(ws).await;
    // the requester has a floor in this 1:1, and many other people have floors elsewhere
    let dm = w.channel(ws, "dm", &[alice.id, bob.id]).await;
    let busy = w.channel(ws, "public", &[alice.id]).await;
    w.bulk(ws, dm, bob.id, &vec![20; 500], "image/png").await; // 10,000 lines
    w.bulk(ws, busy, alice.id, &vec![20; 100], "video/mp4")
        .await; // another conversation's
    sqlx::query(
        "UPDATE membership SET history_from_seq = 3 WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(dm)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    for _ in 0..300 {
        let a = w.member_row(ws, "human").await;
        let b = w.member_row(ws, "human").await;
        let other = w.channel(ws, "dm", &[a, b]).await;
        sqlx::query("UPDATE membership SET history_from_seq = 1 WHERE channel_id = $1")
            .bind(other)
            .execute(&w.su)
            .await
            .unwrap();
    }
    // a sparse conversation: ten thousand messages, three pictures
    let sparse = w.channel(ws, "public", &[alice.id]).await;
    let mut shape = vec![0; 10_000];
    shape[17] = 1;
    shape[5_000] = 1;
    shape[9_990] = 1;
    w.bulk(ws, sparse, alice.id, &shape, "image/png").await;
    sqlx::query("ANALYZE attachment")
        .execute(&w.su)
        .await
        .unwrap();
    sqlx::query("ANALYZE message").execute(&w.su).await.unwrap();

    // each of the three statements — the first page, a middle page and the first page's count — is
    // planned on its own, with the parameters known and unknown: each reads the new index in order
    for generic in [false, true] {
        let mode = if generic { "generic" } else { "custom" };
        for (name, channel, statement) in [
            ("first page", dm, Statement::FirstPage),
            ("middle page", dm, Statement::MiddlePage(250)),
            ("count", dm, Statement::Count),
            ("sparse first page", sparse, Statement::FirstPage),
            ("sparse count", sparse, Statement::Count),
        ] {
            let in_order = !matches!(statement, Statement::Count);
            let nodes = plan_of(&w, ws, alice.id, channel, &statement, generic).await;
            assert_reads_the_new_index(&format!("{name} ({mode} plan)"), &nodes, in_order);
        }
    }

    let [attachment, message] = measured(&w, async {
        let (status, first) = w.list_page(&alice, ws, dm, "kind=media").await;
        assert_eq!(status, 200, "{first}");
        assert_eq!(first["total"].as_i64(), Some(5000), "capped count");
        let middle = base64_url(&format!("v1|{dm}|media|250|{}", Uuid::max()));
        let (status, page) = w
            .list_page(&alice, ws, dm, &format!("kind=media&cursor={middle}"))
            .await;
        assert_eq!(
            (status, page["items"].as_array().map(Vec::len)),
            (200, Some(60)),
            "{page}"
        );
    })
    .await;
    assert_eq!(
        attachment.0, 0,
        "no full scan of attachment: {attachment:?}"
    );
    assert_eq!(message.0, 0, "no full scan of message: {message:?}");

    let [attachment, message] = measured(&w, async {
        let (status, page) = w.list_page(&alice, ws, sparse, "kind=media").await;
        assert_eq!((status, page["total"].as_i64()), (200, Some(3)), "{page}");
    })
    .await;
    assert_eq!(
        (attachment.0, message.0),
        (0, 0),
        "no full scan: {attachment:?} {message:?}"
    );
    assert!(
        message.2 <= 60,
        "a page and its count read no more message rows than the page ({message:?})"
    );
}

// ---------------------------------------------------------------------------
// VA12 — the first step alone
// ---------------------------------------------------------------------------

/// The migrations of this tree **without** the second step (the CHECK), applied to a database of
/// its own. On it the old binding statement (no seq) still binds inside a send-shaped transaction:
/// a server one release behind keeps sending files while the first step stands.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn a_send_writes_the_seq_and_the_first_step_keeps_the_old_statement_working() {
    let _guard = test_lock().await;
    let su = superuser_pool().await;
    let name = format!("momo_step_{}", &Uuid::new_v4().simple().to_string()[..12]);
    sqlx::query(&format!("CREATE DATABASE {name}"))
        .execute(&su)
        .await
        .unwrap();
    let url = {
        let base = database_url();
        let (head, _) = base.rsplit_once('/').expect("a database in the url");
        format!("{head}/{name}")
    };
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(&name);
    std::fs::create_dir_all(&dir).unwrap();
    // the database as the previous release left it: every migration but the first step (195) and
    // the second (the CHECK, a later file)
    let mut second_step = None;
    let mut first_step = None;
    for entry in std::fs::read_dir(default_migrations_dir()).unwrap() {
        let path = entry.unwrap().path();
        let file = path.file_name().unwrap().to_string_lossy().into_owned();
        if file.ends_with("_attachment_message_seq_check.sql") {
            second_step = Some(path);
            continue;
        }
        if file.starts_with("195_") {
            first_step = Some((file, path));
            continue;
        }
        if file.ends_with(".sql") {
            std::fs::copy(&path, dir.join(&file)).unwrap();
        }
    }
    let (first_name, first_path) = first_step.expect("the first step is in the tree");
    run_migrations(&url, &dir, SeedMode::None).expect("the previous release's schema applies");
    let step = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .unwrap();

    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("step-{ws}"))
        .execute(&step)
        .await
        .unwrap();
    let author: Uuid = sqlx::query_scalar(
        "INSERT INTO member (workspace_id, kind, display_name, handle) \
         VALUES ($1, 'human', 'step', 'step') RETURNING id",
    )
    .bind(ws)
    .fetch_one(&step)
    .await
    .unwrap();
    let ch: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id, kind, name, topic, created_by) \
         VALUES ($1, 'public', 'step', '', $2) RETURNING id",
    )
    .bind(ws)
    .bind(author)
    .fetch_one(&step)
    .await
    .unwrap();
    // what the previous release had already bound: two pictures on two messages (the column the
    // first step adds does not exist yet), and one file no message carries
    let old_bound: Vec<(Uuid, i64)> = {
        let mut bound = Vec::new();
        for seq in [3_i64, 7] {
            let message: Uuid = sqlx::query_scalar(
                "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, body) \
                 VALUES ($1, $2, $3, 0, $4, 'before') RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(seq)
            .bind(author)
            .fetch_one(&step)
            .await
            .unwrap();
            let attachment: Uuid = sqlx::query_scalar(
                "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                         drive_file_id, name, mime, size_bytes, status) \
                 VALUES ($1, $2, $3, $4, 'fixture-' || gen_random_uuid(), 'f', 'image/png', 4, 'complete') \
                 RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(author)
            .bind(message)
            .fetch_one(&step)
            .await
            .unwrap();
            bound.push((attachment, seq));
        }
        bound
    };
    let old_unbound: Uuid = sqlx::query_scalar(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, drive_file_id, \
                                 name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, 'fixture-' || gen_random_uuid(), 'f', 'image/png', 4, 'complete') \
         RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(author)
    .fetch_one(&step)
    .await
    .unwrap();

    // the first step is applied over those rows: it fills the bound ones with their message's seq
    // and leaves the unbound one empty
    std::fs::copy(&first_path, dir.join(&first_name)).unwrap();
    run_migrations(&url, &dir, SeedMode::None).expect("the first step applies over existing rows");
    for (attachment, seq) in &old_bound {
        let filled: Option<i64> =
            sqlx::query_scalar("SELECT message_seq FROM attachment WHERE id = $1")
                .bind(attachment)
                .fetch_one(&step)
                .await
                .unwrap();
        assert_eq!(
            filled,
            Some(*seq),
            "the first step fills an already-bound row with its message's seq"
        );
    }
    let unbound: Option<i64> =
        sqlx::query_scalar("SELECT message_seq FROM attachment WHERE id = $1")
            .bind(old_unbound)
            .fetch_one(&step)
            .await
            .unwrap();
    assert_eq!(unbound, None, "an unbound file has no seq to fill");

    let file = |status: &'static str| {
        let step = step.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, drive_file_id, \
                                         name, mime, size_bytes, status) \
                 VALUES ($1, $2, $3, 'fixture-' || gen_random_uuid(), 'f', 'image/png', 4, $4) \
                 RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(author)
            .bind(status)
            .fetch_one(&step)
            .await
            .unwrap()
        }
    };
    // the old server's send: message insert and the binding without a seq, one transaction
    let old_send = |attachment: Uuid, seq: i64| {
        let step = step.clone();
        async move {
            let mut tx = step.begin().await.unwrap();
            let message: Uuid = sqlx::query_scalar(
                "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, body) \
                 VALUES ($1, $2, $3, 0, $4, 'old') RETURNING id",
            )
            .bind(ws)
            .bind(ch)
            .bind(seq)
            .bind(author)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let bound = sqlx::query(
                "UPDATE attachment SET message_id = $2 WHERE id = $1 AND workspace_id = $3",
            )
            .bind(attachment)
            .bind(message)
            .bind(ws)
            .execute(&mut *tx)
            .await;
            match bound {
                Ok(_) => tx
                    .commit()
                    .await
                    .map(|_| message)
                    .map_err(|e| e.to_string()),
                Err(error) => Err(error.to_string()),
            }
        }
    };
    let early = file("complete").await;
    let message = old_send(early, 1)
        .await
        .expect("the old statement still sends on the first step");
    let seq: Option<i64> = sqlx::query_scalar("SELECT message_seq FROM attachment WHERE id = $1")
        .bind(early)
        .fetch_one(&step)
        .await
        .unwrap();
    assert_eq!(
        seq, None,
        "the old statement leaves the seq empty (the list only narrows)"
    );
    let _ = (message, second_step);

    step.close().await;
    sqlx::query(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .execute(&su)
        .await
        .unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
}

// ---------------------------------------------------------------------------
// VA14 — no archive, no write
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_list_touches_no_archive_and_writes_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let ch = w.channel(ws, "public", &[alice.id]).await;
    let photo = w.file(ws, ch, alice.id, "video/mp4", "complete").await;
    w.send(&alice, ws, ch, &[photo], None).await;
    let audit_rows = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap()
    };
    let (calls, audits) = (w.archive_calls.load(Ordering::SeqCst), audit_rows().await);
    let (lines, _) = w.list_all(&alice, ws, ch, 1).await;
    assert_eq!(lines.len(), 1);
    assert_eq!(
        w.archive_calls.load(Ordering::SeqCst),
        calls,
        "the list made no archive call"
    );
    assert_eq!(audit_rows().await, audits, "the list wrote no audit row");
    // the control: the content route does call the archive
    let (status, _) = w
        .get(
            &alice.token,
            format!("/v1/workspaces/{ws}/channels/{ch}/attachments/{photo}/content"),
        )
        .await;
    assert_eq!(status, 200);
    assert!(
        w.archive_calls.load(Ordering::SeqCst) > calls,
        "the counter counts"
    );
}

// ---------------------------------------------------------------------------
// VA15 · VA16 — the budget and the switch
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn the_budget_and_the_switch() {
    let _guard = test_lock().await;
    let w = World::with(|state| {
        state.with_rate_limit(RateLimitConfig {
            attachment_list_per_member_limit: 2,
            message_send_per_member_limit: 2,
            ..RateLimitConfig::default()
        })
    })
    .await;
    let ws = w.workspace().await;
    let alice = w.human(ws).await;
    let bob = w.human(ws).await;
    let ch = w.channel(ws, "public", &[alice.id, bob.id]).await;
    let photo = w.file(ws, ch, alice.id, "image/png", "complete").await;
    w.send(&alice, ws, ch, &[photo], None).await;
    for _ in 0..2 {
        let (status, _) = w.list_page(&alice, ws, ch, "kind=media").await;
        assert_eq!(status, 200);
    }
    let response = w
        .http
        .get(w.url(format!(
            "/v1/workspaces/{ws}/channels/{ch}/attachments?kind=media"
        )))
        .bearer_auth(&alice.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429, "the budget is spent");
    assert!(response.headers().contains_key("retry-after"));
    // the send budget is its own (one send spent of two), and another member still reads
    w.send(&alice, ws, ch, &[], None).await;
    let (status, _) = w.list_page(&bob, ws, ch, "kind=media").await;
    assert_eq!(status, 200, "another member's budget is untouched");

    // the switch off: the same 404 as a path that does not exist; the content route still opens
    let off = World::with(|state| state.with_attachment_list_enabled(false)).await;
    let ws = off.workspace().await;
    let alice = off.human(ws).await;
    let ch = off.channel(ws, "public", &[alice.id]).await;
    let photo = off.file(ws, ch, alice.id, "image/png", "complete").await;
    off.send(&alice, ws, ch, &[photo], None).await;
    let list = off
        .get(
            &alice.token,
            format!("/v1/workspaces/{ws}/channels/{ch}/attachments?kind=media"),
        )
        .await;
    let missing = off
        .get(
            &alice.token,
            format!("/v1/workspaces/{ws}/channels/{ch}/attachment-list?kind=media"),
        )
        .await;
    assert_eq!(list.0, 404, "{}", String::from_utf8_lossy(&list.1));
    assert_eq!(list, missing, "off is a path that does not exist");
    let (status, _) = off
        .get(
            &alice.token,
            format!("/v1/workspaces/{ws}/channels/{ch}/attachments/{photo}/content"),
        )
        .await;
    assert_eq!(status, 200, "the content route does not read the switch");
}
