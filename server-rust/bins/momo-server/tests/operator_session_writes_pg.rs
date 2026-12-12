//! #7101 · #7114 (ADR-0229 D1-1) — an installation operator's `platform:read` session gives no
//! authority over a workspace. It never changes a workspace's own settings in place of that
//! workspace's owner or admin (#7101), and it does not read the settings bag or the link-preview
//! switch either (#7114) — a member or guest holding it gets the plain member's 403.
//!
//! Every write route that used to accept `platform:read` through `require_workspace_operator` is
//! driven here over real HTTP, against real Postgres as the non-bypass `momo_app` role, with a
//! member and a guest of the target workspace whose session carries `platform:read`. Each must be
//! refused with nothing stored and nothing audited, while the workspace owner, an `admin` and an
//! `admin` holding the same scope still pass on the same route (positive controls). The two reads
//! (`GET …/settings`, `GET …/unfurl-settings`) are owner/admin reads; the installation-level
//! read the operator does own (vault status, installation section) still answers.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test operator_session_writes_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | product change that makes it red |
//! |---|---|
//! | `settings_patch_is_an_owner_or_admins_write` | `workspace_settings::patch` back on `require_workspace_operator`, or a `platform:read` shortcut in `require_workspace_admin_write` |
//! | `unfurl_switch_put_is_an_owner_or_admins_write` | `unfurl::put_settings` back on `require_workspace_operator`, or the same shortcut |
//! | `workspace_avatar_upload_and_complete_are_an_owner_or_admins_write` | `workspace_avatar::avatar_upload` or `avatar_complete` back on `require_workspace_operator`, or the same shortcut |
//! | `settings_reads_are_an_owner_or_admins_read` | a `platform:read` shortcut in `require_workspace_admin_read`, or `workspace_settings::get` / `unfurl::get_settings` back on a gate that admits it; the positive controls go red if the read gate refuses an admin or the operator's vault status loses its installation section |

mod common;

use std::net::SocketAddr;
use std::sync::Arc;

use common::{DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_drive::{DriveArchive, StubDriveArchive};
use momo_server::{build_app, AppState};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

/// The refusal `require_workspace_admin_write` answers with. Matching it proves the 403 came from
/// the write gate, not from some later check on the same route.
const WRITE_REFUSAL: &str = "workspace owner/admin required; platform:read is not enough";

/// The refusal `require_workspace_admin_read` answers with (#7114) — the read gate's own 403.
const READ_REFUSAL: &str =
    "workspace owner/admin required to read settings; platform:read is not enough";

async fn start_server(pool: PgPool) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    let base = format!("http://{address}");
    let archive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(&base));
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_drive(archive);
    let app = build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    base
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("op-writes-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

struct Person {
    id: Uuid,
    email: String,
}

async fn seed_person(su: &PgPool, workspace: Uuid, role: &str) -> Person {
    let id = Uuid::new_v4();
    let email = format!("{id}@op-writes.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("seed member");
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
    .expect("seed human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Person { id, email }
}

/// A session of `person` that carries the installation operator's `platform:read` scope.
async fn platform_read_session(su: &PgPool, workspace: Uuid, person: &Person) -> String {
    let scopes = vec!["platform:read".to_string()];
    let jwt = momo_auth::sign_access(person.id, workspace, &scopes, TEST_JWT_SECRET)
        .expect("sign a platform:read session")
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), $4, 'op-writes-session')",
    )
    .bind(workspace)
    .bind(person.id)
    .bind(&jwt)
    .bind(&scopes)
    .execute(su)
    .await
    .expect("record the platform:read session");
    jwt
}

async fn set_role(su: &PgPool, workspace: Uuid, person: &Person, role: &str) {
    sqlx::query(
        "UPDATE workspace_membership SET role = $3::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace)
    .bind(person.id)
    .bind(role)
    .execute(su)
    .await
    .expect("change workspace role");
}

async fn audit_rows(su: &PgPool, workspace: Uuid, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2")
        .bind(workspace)
        .bind(action)
        .fetch_one(su)
        .await
        .expect("count audit rows")
}

/// The target workspace, with an owner, an `admin`, an `admin` holding `platform:read`, and a
/// member and a guest whose sessions carry `platform:read` (installation operator credentials
/// held by someone who is not an administrator of this workspace).
struct Rig {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    workspace: Uuid,
    owner: String,
    admin: String,
    admin_operator: String,
    member_operator: String,
    guest_operator: String,
    /// A plain member with an ordinary login session — the existing member read contract.
    member: String,
}

async fn rig() -> Rig {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let workspace = seed_workspace(&su).await;
    let owner = seed_person(&su, workspace, "owner").await;
    let admin = seed_person(&su, workspace, "admin").await;
    let admin_op = seed_person(&su, workspace, "admin").await;
    let member_op = seed_person(&su, workspace, "member").await;
    let guest_op = seed_person(&su, workspace, "guest").await;
    let plain_member = seed_person(&su, workspace, "member").await;
    Rig {
        owner: common::login(&http, &base, workspace, &owner.email).await,
        admin: common::login(&http, &base, workspace, &admin.email).await,
        admin_operator: platform_read_session(&su, workspace, &admin_op).await,
        member_operator: platform_read_session(&su, workspace, &member_op).await,
        guest_operator: platform_read_session(&su, workspace, &guest_op).await,
        member: common::login(&http, &base, workspace, &plain_member.email).await,
        su,
        base,
        http,
        workspace,
    }
}

async fn send(
    http: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut request = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("request");
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    (status, body)
}

fn assert_read_refused(who: &str, route: &str, status: u16, body: &Value) {
    assert_eq!(status, 403, "{who} on {route} must be refused: {body}");
    assert_eq!(
        body["error"]["message"],
        json!(READ_REFUSAL),
        "{who} on {route} must be refused by the read gate: {body}"
    );
}

fn assert_write_refused(who: &str, route: &str, status: u16, body: &Value) {
    assert_eq!(status, 403, "{who} on {route} must be refused: {body}");
    assert_eq!(
        body["error"]["message"],
        json!(WRITE_REFUSAL),
        "{who} on {route} must be refused by the write gate: {body}"
    );
}

async fn stored_settings(su: &PgPool, workspace: Uuid) -> Value {
    sqlx::query_scalar::<_, Option<Value>>("SELECT settings FROM workspace WHERE id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("read workspace.settings")
        .unwrap_or(Value::Null)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn settings_patch_is_an_owner_or_admins_write() {
    let _guard = test_lock().await;
    let r = rig().await;
    let url = format!("{}/v1/workspaces/{}/settings", r.base, r.workspace);
    let before = stored_settings(&r.su, r.workspace).await;

    for (who, token) in [
        ("member+platform:read", &r.member_operator),
        ("guest+platform:read", &r.guest_operator),
    ] {
        let (status, body) = send(
            &r.http,
            reqwest::Method::PATCH,
            &url,
            token,
            Some(json!({"welcome_prompt": format!("set by {who}")})),
        )
        .await;
        assert_write_refused(who, "PATCH settings", status, &body);
    }
    assert_eq!(
        stored_settings(&r.su, r.workspace).await,
        before,
        "a refused settings write stores nothing"
    );
    assert_eq!(
        audit_rows(&r.su, r.workspace, "workspace_setting.updated").await,
        0,
        "a refused settings write audits nothing"
    );

    // #7114: the read is an owner/admin read too.
    let (status, body) = send(
        &r.http,
        reqwest::Method::GET,
        &url,
        &r.member_operator,
        None,
    )
    .await;
    assert_read_refused("member+platform:read", "GET settings", status, &body);

    // Positive controls: the owner, an admin, and an admin who also holds platform:read.
    for (who, token) in [
        ("owner", &r.owner),
        ("admin", &r.admin),
        ("admin+platform:read", &r.admin_operator),
    ] {
        let prompt = format!("set by {who}");
        let (status, body) = send(
            &r.http,
            reqwest::Method::PATCH,
            &url,
            token,
            Some(json!({"welcome_prompt": prompt})),
        )
        .await;
        assert_eq!(status, 200, "{who} writes the settings: {body}");
        assert_eq!(
            stored_settings(&r.su, r.workspace).await["welcome_prompt"],
            json!(prompt),
            "{who}'s write is stored"
        );
    }
    assert_eq!(
        audit_rows(&r.su, r.workspace, "workspace_setting.updated").await,
        3,
        "each allowed write leaves one audit row"
    );
}

async fn unfurl_rows(su: &PgPool, workspace: Uuid) -> Vec<bool> {
    sqlx::query_scalar("SELECT enabled FROM workspace_unfurl_setting WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_all(su)
        .await
        .expect("read workspace_unfurl_setting")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn unfurl_switch_put_is_an_owner_or_admins_write() {
    let _guard = test_lock().await;
    let r = rig().await;
    let url = format!("{}/v1/workspaces/{}/unfurl-settings", r.base, r.workspace);

    for (who, token) in [
        ("member+platform:read", &r.member_operator),
        ("guest+platform:read", &r.guest_operator),
    ] {
        let (status, body) = send(
            &r.http,
            reqwest::Method::PUT,
            &url,
            token,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_write_refused(who, "PUT unfurl-settings", status, &body);
    }
    assert!(
        unfurl_rows(&r.su, r.workspace).await.is_empty(),
        "a refused unfurl switch write stores no row"
    );
    assert_eq!(
        audit_rows(&r.su, r.workspace, "unfurl_setting.updated").await,
        0,
        "a refused unfurl switch write audits nothing"
    );

    // #7114: the read is an owner/admin read too; the owner still sees the switch on.
    let (status, body) = send(
        &r.http,
        reqwest::Method::GET,
        &url,
        &r.member_operator,
        None,
    )
    .await;
    assert_read_refused("member+platform:read", "GET unfurl-settings", status, &body);
    let (status, body) = send(&r.http, reqwest::Method::GET, &url, &r.owner, None).await;
    assert_eq!(status, 200, "the owner reads the unfurl switch: {body}");
    assert_eq!(
        body["enabled"],
        json!(true),
        "nothing turned the switch off"
    );

    // Positive controls.
    for (who, token, enabled) in [
        ("owner", &r.owner, false),
        ("admin", &r.admin, true),
        ("admin+platform:read", &r.admin_operator, false),
    ] {
        let (status, body) = send(
            &r.http,
            reqwest::Method::PUT,
            &url,
            token,
            Some(json!({"enabled": enabled})),
        )
        .await;
        assert_eq!(status, 200, "{who} sets the unfurl switch: {body}");
        assert_eq!(
            unfurl_rows(&r.su, r.workspace).await,
            vec![enabled],
            "{who}'s write is stored"
        );
    }
    assert_eq!(
        audit_rows(&r.su, r.workspace, "unfurl_setting.updated").await,
        3,
        "each allowed write leaves one audit row"
    );
}

const AVATAR_BYTES: &[u8] = b"\x89PNG\r\n\x1a\n-not-really-but-the-stub-does-not-care";

fn avatar_upload_body() -> Value {
    json!({"name": "logo.png", "mime": "image/png", "size": AVATAR_BYTES.len()})
}

async fn avatar_rows(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_avatar_media WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count avatar media")
}

async fn workspace_avatar(su: &PgPool, workspace: Uuid) -> Option<Uuid> {
    sqlx::query_scalar("SELECT avatar_media_id FROM workspace WHERE id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("read workspace.avatar_media_id")
}

/// Start an upload session as `token` and put the bytes in the stub archive; the media id.
async fn start_avatar_upload(r: &Rig, token: &str) -> String {
    let url = format!("{}/v1/workspaces/{}/avatar/uploads", r.base, r.workspace);
    let (status, created) = send(
        &r.http,
        reqwest::Method::POST,
        &url,
        token,
        Some(avatar_upload_body()),
    )
    .await;
    assert_eq!(status, 201, "an upload session is created: {created}");
    let upload_url = created["uploadUrl"].as_str().expect("uploadUrl");
    let uploaded = r
        .http
        .put(upload_url)
        .header(reqwest::header::CONTENT_TYPE, "image/png")
        .body(AVATAR_BYTES.to_vec())
        .send()
        .await
        .expect("stub upload");
    assert_eq!(
        uploaded.status(),
        200,
        "the bytes go straight to the archive"
    );
    created["id"].as_str().expect("id").to_string()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn workspace_avatar_upload_and_complete_are_an_owner_or_admins_write() {
    let _guard = test_lock().await;
    let r = rig().await;
    let uploads = format!("{}/v1/workspaces/{}/avatar/uploads", r.base, r.workspace);

    // create_upload: no session, no row.
    for (who, token) in [
        ("member+platform:read", &r.member_operator),
        ("guest+platform:read", &r.guest_operator),
    ] {
        let (status, body) = send(
            &r.http,
            reqwest::Method::POST,
            &uploads,
            token,
            Some(avatar_upload_body()),
        )
        .await;
        assert_write_refused(who, "POST avatar/uploads", status, &body);
    }
    assert_eq!(
        avatar_rows(&r.su, r.workspace).await,
        0,
        "a refused upload start leaves no media row"
    );

    // complete: a person who started an upload as an admin and is now a member or a guest
    // carrying platform:read cannot finish it, and the workspace avatar does not move.
    let ws = r.workspace;
    let demoted = seed_person(&r.su, ws, "admin").await;
    let demoted_session = platform_read_session(&r.su, ws, &demoted).await;
    let media = start_avatar_upload(&r, &demoted_session).await;
    let complete = format!("{}/v1/workspaces/{ws}/avatar/{media}/complete", r.base);
    for role in ["member", "guest"] {
        set_role(&r.su, ws, &demoted, role).await;
        let (status, body) = send(
            &r.http,
            reqwest::Method::POST,
            &complete,
            &demoted_session,
            None,
        )
        .await;
        assert_write_refused(
            &format!("{role}+platform:read"),
            "POST avatar/{id}/complete",
            status,
            &body,
        );
        assert_eq!(
            workspace_avatar(&r.su, ws).await,
            None,
            "a refused completion does not repoint the workspace avatar"
        );
    }

    // Positive control on the very same upload: back as an admin, it completes.
    set_role(&r.su, ws, &demoted, "admin").await;
    let (status, body) = send(
        &r.http,
        reqwest::Method::POST,
        &complete,
        &demoted_session,
        None,
    )
    .await;
    assert_eq!(
        status, 200,
        "an admin+platform:read finishes the upload: {body}"
    );
    assert_eq!(body["status"], json!("complete"));
    assert_eq!(
        workspace_avatar(&r.su, ws).await.map(|id| id.to_string()),
        Some(media),
        "the completed upload is the workspace avatar"
    );

    // Positive controls: the owner and an admin set it end to end.
    for (who, token) in [("owner", &r.owner), ("admin", &r.admin)] {
        let media = start_avatar_upload(&r, token).await;
        let complete = format!("{}/v1/workspaces/{ws}/avatar/{media}/complete", r.base);
        let (status, body) = send(&r.http, reqwest::Method::POST, &complete, token, None).await;
        assert_eq!(status, 200, "{who} completes the avatar: {body}");
        assert_eq!(
            workspace_avatar(&r.su, ws).await.map(|id| id.to_string()),
            Some(media),
            "{who}'s avatar is the workspace avatar"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn settings_reads_are_an_owner_or_admins_read() {
    let _guard = test_lock().await;
    let r = rig().await;
    let ws = r.workspace;
    // A key only an owner/admin may read through this route, so a leak is visible in the body.
    let (status, body) = send(
        &r.http,
        reqwest::Method::PATCH,
        &format!("{}/v1/workspaces/{ws}/settings", r.base),
        &r.owner,
        Some(json!({"welcome_prompt": "owner-only-read-7114"})),
    )
    .await;
    assert_eq!(status, 200, "the owner seeds a settings key: {body}");

    let reads = [
        (
            "GET settings",
            format!("{}/v1/workspaces/{ws}/settings", r.base),
        ),
        (
            "GET settings?include",
            format!(
                "{}/v1/workspaces/{ws}/settings?include=team_ai_limits_status",
                r.base
            ),
        ),
        (
            "GET unfurl-settings",
            format!("{}/v1/workspaces/{ws}/unfurl-settings", r.base),
        ),
    ];

    for (route, url) in &reads {
        // Negative controls: operator credentials held by a member or a guest change nothing.
        for (who, token) in [
            ("member+platform:read", &r.member_operator),
            ("guest+platform:read", &r.guest_operator),
        ] {
            let (status, body) = send(&r.http, reqwest::Method::GET, url, token, None).await;
            assert_read_refused(who, route, status, &body);
        }
        // The existing member contract: a plain member is refused by the same gate.
        let (status, body) = send(&r.http, reqwest::Method::GET, url, &r.member, None).await;
        assert_read_refused("member", route, status, &body);
        // Positive controls: the owner, an admin, and an admin who also holds platform:read.
        for (who, token) in [
            ("owner", &r.owner),
            ("admin", &r.admin),
            ("admin+platform:read", &r.admin_operator),
        ] {
            let (status, body) = send(&r.http, reqwest::Method::GET, url, token, None).await;
            assert_eq!(status, 200, "{who} reads {route}: {body}");
            if route.starts_with("GET settings") {
                assert_eq!(
                    body["welcome_prompt"],
                    json!("owner-only-read-7114"),
                    "{who} reads the stored bag on {route}"
                );
            } else {
                assert_eq!(body["enabled"], json!(true), "{who} reads the switch");
            }
        }
    }

    // The installation-level read the operator does own still answers on the same session:
    // vault status shows the installation section, and still no workspace section.
    let vault = format!("{}/v1/workspaces/{ws}/vault/status", r.base);
    let (status, body) = send(
        &r.http,
        reqwest::Method::GET,
        &vault,
        &r.member_operator,
        None,
    )
    .await;
    assert_eq!(
        status, 200,
        "member+platform:read reads vault status: {body}"
    );
    assert_eq!(
        body["sections"]["installation"]["status"],
        json!("ok"),
        "the operator keeps the installation section: {body}"
    );
    assert_eq!(
        body["sections"]["workspace"]["status"],
        json!("no_permission"),
        "the operator gets no workspace section: {body}"
    );
    // Control: the plain member's vault status has no installation section.
    let (status, body) = send(&r.http, reqwest::Method::GET, &vault, &r.member, None).await;
    assert_eq!(status, 200, "a plain member reads vault status: {body}");
    assert_eq!(
        body["sections"]["installation"]["status"],
        json!("no_permission"),
        "a plain member gets no installation section: {body}"
    );
}
