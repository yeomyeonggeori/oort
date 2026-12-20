//! #7343 — Attachment content SHA-256 capture on upload/complete (human + agent paths).
//!
//! Grounded in ADR-0231 (Accepted) D1 · workspace vault amendment · threat table,
//! and storage boundaries ADR-0151 · ADR-0169.
//!
//! ```text
//! cargo build -p momo-expressions --bins
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:PORT/DB \
//!   cargo test -p momo-server --test attachment_sha256_conformance_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Each test proves real behavior over TCP against a real PostgreSQL 18 (`momo_app`,
//! NOBYPASSRLS) and a real `LocalDriveArchive` (plus controlled archive wrappers for
//! Google metadata / mismatch / replay cases):
//!
//! | test | AC | revert that turns it red |
//! |---|---|---|
//! | `human_local_upload_records_sha256_atomically_and_never_leaks_on_any_surface` | AC 1, 2, 3, 8 | drop `content_sha256` from `settle_upload_in_tx`, skip last chunk in `local::stream_into`, or project `content_sha256` into REST / outbox / audit / logs |
//! | `google_complete_records_valid_sha256_and_allows_null_when_missing_or_malformed` | AC 4 | read `file_content` during `complete` or fail completion when `DriveFile.sha256` is `None` |
//! | `failure_concurrent_complete_and_replay_preserve_sha256_invariants` | AC 6 | write `content_sha256` on `matched = false`, drop `locked.status == "complete"` / `AND status = 'pending'` guard, or overwrite `content_sha256` on replay |
//! | `agent_picture_and_agent_port_picture_record_stored_bytes_sha256_after_reencode` | AC 1, 5, 8 | hash raw input bytes instead of `prepared.data` in `agent_media.rs`/`agent_uploads.rs`, or omit `content_sha256` in `write_picture_in_tx`/`write_upload_picture_in_tx` |
//! | `same_file_existence_is_indistinguishable_across_workspaces_and_private_channels` | AC 7 | branch upload/complete/send/list behavior or deduplicate storage object when the same `content_sha256` exists in another workspace or an unreadable private channel |
//! | `measure_workspace_sha256_coverage_and_duplicate_ratio_totals_only` | AC 10 | leaves completed local uploads NULL or fails to compute workspace-wide aggregate ratios |

mod common;
#[path = "common/expression_children.rs"]
mod expression_children;

use std::io::Cursor;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use common::{DEFAULT_REALTIME_URL, TEST_JWT_SECRET};
use futures::StreamExt;
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_drive::{
    sha256_bytes, ByteRange, DriveArchive, DriveContent, DriveError, DriveFile, DriveRangeContent,
    DriveUploadSession, LocalDriveArchive, UploadBody, MAX_ATTACHMENT_BYTES,
};
use momo_messaging::{
    issue_agent_upload_in_tx, mint_agent_picture_in_tx, settle_upload_in_tx,
    AGENT_MEDIA_PATH_PREFIX, AGENT_UPLOADS_PATH_PREFIX,
};
use momo_server::config::{AgentPortConfig, T3Settings};
use momo_server::{build_app, AppState};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

static GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// ---------------------------------------------------------------------------
// Log capture (AC 1: verify 0 occurrences of sha256 in logs)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);
struct CaptureWriter(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for CaptureWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
    type Writer = CaptureWriter;
    fn make_writer(&'a self) -> CaptureWriter {
        CaptureWriter(self.0.clone())
    }
}

impl Capture {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

fn capture_logs() -> Capture {
    static CAPTURE: OnceLock<Capture> = OnceLock::new();
    CAPTURE
        .get_or_init(|| {
            let capture = Capture::default();
            let _ = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(capture.clone())
                .try_init();
            capture
        })
        .clone()
}

fn require_decoder() {
    if std::env::var_os("OORT_EXPRESSION_DECODER").is_some() {
        return;
    }
    let path = expression_children::ready("momo-expression-decoder");
    assert!(
        path.is_ok(),
        "build the decoder first: cargo build -p momo-expressions --bins ({path:?})"
    );
}

// ---------------------------------------------------------------------------
// Encoding / non-leak helpers (AC 1)
// ---------------------------------------------------------------------------

fn hex_lower(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// All hex and base64 encodings of a 32-byte SHA-256 digest that must never
/// appear on any wire response, realtime/outbox payload, audit record, or log.
fn digest_needles(digest: &[u8; 32]) -> Vec<(&'static str, String)> {
    let lower = hex_lower(digest);
    let upper = lower.to_ascii_uppercase();
    vec![
        ("hex-lower", lower),
        ("hex-upper", upper),
        ("base64-std", STANDARD.encode(digest)),
        ("base64-std-nopad", STANDARD_NO_PAD.encode(digest)),
        ("base64-url", URL_SAFE.encode(digest)),
        ("base64-url-nopad", URL_SAFE_NO_PAD.encode(digest)),
    ]
}

fn assert_absent_in_text(surface: &str, text: &str, digest: &[u8; 32]) {
    for (encoding, needle) in digest_needles(digest) {
        assert!(
            !text.contains(&needle),
            "content_sha256 leaked on {surface} as {encoding}: found `{needle}`"
        );
    }
}

async fn assert_no_db_or_log_leak(su: &PgPool, ws: Uuid, digest: &[u8; 32], logs: &Capture) {
    let outbox_rows: Vec<String> =
        sqlx::query_scalar("SELECT payload::text FROM outbox WHERE workspace_id = $1 ORDER BY id")
            .bind(ws)
            .fetch_all(su)
            .await
            .expect("read outbox rows");
    for (idx, row) in outbox_rows.iter().enumerate() {
        assert_absent_in_text(&format!("outbox.payload[{idx}]"), row, digest);
    }

    let audit_rows: Vec<String> = sqlx::query_scalar(
        "SELECT to_jsonb(a)::text FROM audit_log a WHERE a.workspace_id = $1 ORDER BY a.created_at, a.id",
    )
    .bind(ws)
    .fetch_all(su)
    .await
    .expect("read audit_log rows");
    assert!(
        !audit_rows.is_empty(),
        "audit_log scan must be non-vacuous for workspace {ws}"
    );
    for (idx, row) in audit_rows.iter().enumerate() {
        assert_absent_in_text(&format!("audit_log[{idx}]"), row, digest);
    }

    assert_absent_in_text("tracing logs", &logs.text(), digest);
}

// ---------------------------------------------------------------------------
// Temp archive & wrapper doubles
// ---------------------------------------------------------------------------

struct ArchiveDir(PathBuf);

impl ArchiveDir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("oort-sha256-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp archive dir");
        Self(dir)
    }
}

impl Drop for ArchiveDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug, Default)]
struct MetaOverride {
    mime: Option<String>,
    size_bytes: Option<i64>,
    /// `None` => keep inner sha256; `Some(v)` => replace with `v`.
    sha256: Option<Option<[u8; 32]>>,
}

#[derive(Debug)]
struct ControlledArchive {
    inner: LocalDriveArchive,
    override_meta: Mutex<MetaOverride>,
    content_reads: AtomicUsize,
    created_ids: Mutex<Vec<String>>,
}

impl ControlledArchive {
    fn open(dir: &ArchiveDir, base_url: &str) -> Self {
        let inner =
            LocalDriveArchive::open(dir.0.to_str(), base_url).expect("open local drive archive");
        Self {
            inner,
            override_meta: Mutex::new(MetaOverride::default()),
            content_reads: AtomicUsize::new(0),
            created_ids: Mutex::new(Vec::new()),
        }
    }

    fn set_override(&self, next: MetaOverride) {
        *self.override_meta.lock().unwrap() = next;
    }

    fn content_reads(&self) -> usize {
        self.content_reads.load(Ordering::SeqCst)
    }

    fn created_ids(&self) -> Vec<String> {
        self.created_ids.lock().unwrap().clone()
    }

    async fn read_stored_bytes(&self, file_id: &str) -> Vec<u8> {
        let content = self
            .inner
            .file_content(file_id, MAX_ATTACHMENT_BYTES)
            .await
            .expect("read stored object from local archive");
        let mut body = content.body;
        let mut out = Vec::new();
        while let Some(chunk) = body.next().await {
            out.extend_from_slice(&chunk.expect("chunk"));
        }
        out
    }
}

#[async_trait]
impl DriveArchive for ControlledArchive {
    fn backend_kind(&self) -> &'static str {
        self.inner.backend_kind()
    }

    fn accepts_stub_uploads(&self) -> bool {
        self.inner.accepts_stub_uploads()
    }

    async fn create_resumable_upload(
        &self,
        channel_id: Uuid,
        name: &str,
        mime: &str,
        size_bytes: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        let session = self
            .inner
            .create_resumable_upload(channel_id, name, mime, size_bytes)
            .await?;
        self.created_ids
            .lock()
            .unwrap()
            .push(session.drive_file_id.clone());
        Ok(session)
    }

    async fn file_metadata(&self, file_id: &str) -> Result<DriveFile, DriveError> {
        let mut file = self.inner.file_metadata(file_id).await?;
        let ov = self.override_meta.lock().unwrap();
        if let Some(mime) = &ov.mime {
            file.mime = mime.clone();
        }
        if let Some(size) = ov.size_bytes {
            file.size_bytes = size;
        }
        if let Some(sha) = ov.sha256 {
            file.sha256 = sha;
        }
        Ok(file)
    }

    async fn file_content(
        &self,
        file_id: &str,
        max_bytes: i64,
    ) -> Result<DriveContent, DriveError> {
        self.content_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.file_content(file_id, max_bytes).await
    }

    async fn file_range(
        &self,
        file_id: &str,
        range: ByteRange,
        max_bytes: i64,
    ) -> Result<DriveRangeContent, DriveError> {
        self.content_reads.fetch_add(1, Ordering::SeqCst);
        self.inner.file_range(file_id, range, max_bytes).await
    }

    async fn delete_file(&self, file_id: &str) -> Result<(), DriveError> {
        self.inner.delete_file(file_id).await
    }

    async fn accept_stub_upload(
        &self,
        token: &str,
        mime: Option<&str>,
        content_length: Option<u64>,
        body: UploadBody,
    ) -> Result<(), DriveError> {
        self.inner
            .accept_stub_upload(token, mime, content_length, body)
            .await
    }

    async fn put_object(
        &self,
        channel_id: Uuid,
        name: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> Result<DriveFile, DriveError> {
        let file = self.inner.put_object(channel_id, name, mime, bytes).await?;
        self.created_ids
            .lock()
            .unwrap()
            .push(file.drive_file_id.clone());
        Ok(file)
    }
}

// ---------------------------------------------------------------------------
// Server & DB fixture helpers
// ---------------------------------------------------------------------------

async fn start_server(app_pool: PgPool, dir: &ArchiveDir) -> (String, Arc<ControlledArchive>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let addr: SocketAddr = listener.local_addr().expect("addr");
    let base = format!("http://{addr}");
    let archive = Arc::new(ControlledArchive::open(dir, &base));
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_drive(archive.clone())
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_t3(T3Settings {
        public_base_url: Some("https://oort.example.test".to_string()),
        ..T3Settings::default()
    });
    let router = build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (base, archive)
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()
        .expect("http client")
}

struct HumanUser {
    member_id: Uuid,
    jwt: String,
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $3)")
        .bind(ws)
        .bind(format!("{tag}-{}", &ws.simple().to_string()[..8]))
        .bind(tag)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, handle_prefix: &str) -> HumanUser {
    let member_id = Uuid::new_v4();
    let short = &member_id.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human', $3, $4)",
    )
    .bind(member_id)
    .bind(ws)
    .bind(format!("{handle_prefix}-{short}"))
    .bind(format!("{handle_prefix}-{short}"))
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) \
         VALUES($1, $2, $3, true)",
    )
    .bind(member_id)
    .bind(ws)
    .bind(format!("{member_id}@sha256.test"))
    .execute(su)
    .await
    .expect("seed human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, 'member')",
    )
    .bind(ws)
    .bind(member_id)
    .execute(su)
    .await
    .expect("seed workspace membership");
    let jwt = momo_auth::sign_access(member_id, ws, &[], TEST_JWT_SECRET)
        .expect("sign access jwt")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 'sha256-test')",
    )
    .bind(ws)
    .bind(member_id)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("seed session token");
    HumanUser { member_id, jwt }
}

async fn seed_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    name_prefix: &str,
    members: &[Uuid],
) -> Uuid {
    let ch = Uuid::new_v4();
    let short = &ch.simple().to_string()[..8];
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) \
         VALUES($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(format!("{name_prefix}-{short}"))
    .bind(kind == "public")
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    for &member in members {
        sqlx::query(
            "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1, $2, $3)",
        )
        .bind(ws)
        .bind(ch)
        .bind(member)
        .execute(su)
        .await
        .expect("seed membership");
    }
    ch
}

async fn read_attachment_row(
    su: &PgPool,
    attachment_id: Uuid,
) -> (String, Option<String>, Option<Vec<u8>>) {
    sqlx::query_as(
        "SELECT status::text, drive_file_id, content_sha256 FROM attachment WHERE id = $1",
    )
    .bind(attachment_id)
    .fetch_one(su)
    .await
    .expect("read attachment row")
}

fn deterministic_bytes(len: usize, mut state: u64) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for chunk in out.chunks_exact_mut(8) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        chunk.copy_from_slice(&state.to_le_bytes());
    }
    let rem = len % 8;
    if rem > 0 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out[len - rem..].copy_from_slice(&state.to_le_bytes()[..rem]);
    }
    out
}

/// Upload bytes in multiple chunks via `create_upload` -> `PUT` -> `complete`.
#[allow(clippy::too_many_arguments)]
async fn upload_and_complete(
    client: &reqwest::Client,
    base: &str,
    ws: Uuid,
    ch: Uuid,
    jwt: &str,
    name: &str,
    mime: &str,
    payload: Vec<u8>,
) -> (Uuid, Value, Value) {
    let create_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "name": name,
            "mime": mime,
            "size": payload.len() as i64,
        }))
        .send()
        .await
        .expect("create upload request");
    assert_eq!(create_resp.status().as_u16(), 201);
    let create_json: Value = create_resp.json().await.expect("create upload json");
    let att_id = Uuid::parse_str(create_json["id"].as_str().unwrap()).expect("att uuid");
    let upload_url = create_json["uploadUrl"].as_str().unwrap().to_string();

    // Stream in multiple chunks so multi-chunk upload is exercised over real TCP.
    let chunk_size = 64 * 1024;
    let chunks: Vec<Result<Vec<u8>, std::io::Error>> = payload
        .chunks(chunk_size)
        .map(|slice| Ok(slice.to_vec()))
        .collect();
    let put_resp = client
        .put(&upload_url)
        .header("content-type", mime)
        .header("content-length", payload.len().to_string())
        .body(reqwest::Body::wrap_stream(futures::stream::iter(chunks)))
        .send()
        .await
        .expect("PUT upload bytes");
    assert_eq!(put_resp.status().as_u16(), 200);

    let complete_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/complete"
        ))
        .bearer_auth(jwt)
        .send()
        .await
        .expect("complete request");
    assert_eq!(complete_resp.status().as_u16(), 200);
    let complete_json: Value = complete_resp.json().await.expect("complete json");
    (att_id, create_json, complete_json)
}

// ---------------------------------------------------------------------------
// Image specimen builders for AC 5 (guaranteed-transform EXIF JPEG & >1024px PNG)
// ---------------------------------------------------------------------------

fn encode_image(img: image::DynamicImage, format: image::ImageFormat) -> Vec<u8> {
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, format).expect("encode image");
    buf.into_inner()
}

fn exif_injected_jpeg() -> Vec<u8> {
    let img = image::RgbImage::from_fn(240, 160, |x, _| {
        if x < 120 {
            image::Rgb([220, 40, 40])
        } else {
            image::Rgb([40, 60, 220])
        }
    });
    let base_jpeg = encode_image(
        image::DynamicImage::ImageRgb8(img),
        image::ImageFormat::Jpeg,
    );

    // Minimal big-endian TIFF EXIF with Orientation = 6 (90° CW) and camera Make.
    let mut tiff = b"MM\0*".to_vec();
    tiff.extend_from_slice(&8u32.to_be_bytes()); // IFD0 offset
    tiff.extend_from_slice(&2u16.to_be_bytes()); // 2 entries
    let data_offset = (8 + 2 + 2 * 12 + 4) as u32;
    let make = b"OORT-CAM-7343\0";
    // Tag 0x010F Make (ASCII)
    tiff.extend_from_slice(&0x010Fu16.to_be_bytes());
    tiff.extend_from_slice(&2u16.to_be_bytes());
    tiff.extend_from_slice(&(make.len() as u32).to_be_bytes());
    tiff.extend_from_slice(&data_offset.to_be_bytes());
    // Tag 0x0112 Orientation = 6 (SHORT)
    tiff.extend_from_slice(&0x0112u16.to_be_bytes());
    tiff.extend_from_slice(&3u16.to_be_bytes());
    tiff.extend_from_slice(&1u32.to_be_bytes());
    tiff.extend_from_slice(&[0, 6, 0, 0]);
    tiff.extend_from_slice(&0u32.to_be_bytes()); // next IFD
    tiff.extend_from_slice(make);

    let mut app1 = b"Exif\0\0".to_vec();
    app1.extend_from_slice(&tiff);
    let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
    out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
    out.extend_from_slice(&app1);
    out.extend_from_slice(&base_jpeg[2..]);
    out
}

fn oversized_rgba_png() -> Vec<u8> {
    // 1280x640 > 1024px long-side cap: guaranteed resize + re-encode by isolated decoder.
    let img = image::RgbaImage::from_fn(1280, 640, |x, y| {
        image::Rgba([
            ((x * 255) / 1280) as u8,
            ((y * 255) / 640) as u8,
            180,
            if x < 640 { 255 } else { 180 },
        ])
    });
    encode_image(
        image::DynamicImage::ImageRgba8(img),
        image::ImageFormat::Png,
    )
}

// ---------------------------------------------------------------------------
// Test 1: AC 1, AC 2, AC 3, AC 8 — Human local upload (5 MiB multi-chunk + image)
//         atomic complete write + zero leakage across all surfaces
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server"]
async fn human_local_upload_records_sha256_atomically_and_never_leaks_on_any_surface() {
    let _gate = GATE.lock().await;
    let logs = capture_logs();
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let dir = ArchiveDir::new("human-local");
    let (base, archive) = start_server(app_pool, &dir).await;
    let client = http_client();

    let ws = seed_workspace(&su, "sha-human").await;
    let alice = seed_human(&su, ws, "alice").await;
    let ch = seed_channel(&su, ws, "public", "files", &[alice.member_id]).await;

    // 1. 5 MiB random payload streamed over HTTP in multiple chunks.
    let five_mib = deterministic_bytes(5 * 1024 * 1024, 0x7343_0001_cafe_babe);
    let create_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(&alice.jwt)
        .json(&json!({
            "name": "random-5mib.bin",
            "mime": "application/octet-stream",
            "size": five_mib.len() as i64,
        }))
        .send()
        .await
        .expect("create upload");
    assert_eq!(create_resp.status().as_u16(), 201);
    let create_body = create_resp.text().await.expect("create body");
    let create_json: Value = serde_json::from_str(&create_body).expect("json");
    let att_id = Uuid::parse_str(create_json["id"].as_str().unwrap()).unwrap();
    let upload_url = create_json["uploadUrl"].as_str().unwrap().to_string();

    // Before complete: status=pending, content_sha256=NULL.
    let (status_pre, _, sha_pre) = read_attachment_row(&su, att_id).await;
    assert_eq!(status_pre, "pending");
    assert_eq!(sha_pre, None);

    let chunks: Vec<Result<Vec<u8>, std::io::Error>> = five_mib
        .chunks(128 * 1024 + 13)
        .map(|s| Ok(s.to_vec()))
        .collect();
    assert!(chunks.len() > 30);
    let put_resp = client
        .put(&upload_url)
        .header("content-type", "application/octet-stream")
        .header("content-length", five_mib.len().to_string())
        .body(reqwest::Body::wrap_stream(futures::stream::iter(chunks)))
        .send()
        .await
        .expect("PUT 5 MiB");
    assert_eq!(put_resp.status().as_u16(), 200);

    // Still pending & NULL before complete is called.
    let (status_mid, _, sha_mid) = read_attachment_row(&su, att_id).await;
    assert_eq!(status_mid, "pending");
    assert_eq!(sha_mid, None);

    // Complete -> status transitions to complete AND content_sha256 is written in the same tx.
    let complete_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/complete"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("complete");
    assert_eq!(complete_resp.status().as_u16(), 200);
    let complete_headers = format!("{:?}", complete_resp.headers());
    let complete_body = complete_resp.text().await.expect("complete body");

    let (status_post, drive_file_id, sha_post) = read_attachment_row(&su, att_id).await;
    assert_eq!(status_post, "complete");
    let drive_file_id = drive_file_id.expect("drive_file_id");
    let stored_bytes = archive.read_stored_bytes(&drive_file_id).await;
    let expected_sha = sha256_bytes(&stored_bytes);
    assert_eq!(
        sha_post.as_deref(),
        Some(expected_sha.as_slice()),
        "stored content_sha256 must match sha256 of bytes read back from local archive"
    );

    // Bind to a message so outbox.payload + GET /messages + GET /attachments?kind=media are checked too.
    let send_resp = client
        .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&alice.jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4().to_string(),
            "body": "attached 5MiB",
            "attachmentIds": [att_id.to_string()],
        }))
        .send()
        .await
        .expect("send message");
    assert_eq!(send_resp.status().as_u16(), 201);
    let send_body = send_resp.text().await.expect("send body");

    let list_msg_resp = client
        .get(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("list messages");
    assert_eq!(list_msg_resp.status().as_u16(), 200);
    let list_msg_body = list_msg_resp.text().await.expect("list messages body");

    let content_head = client
        .head(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/content"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("HEAD content");
    assert_eq!(content_head.status().as_u16(), 200);
    let content_headers = format!("{:?}", content_head.headers());

    // Also upload an image so `GET /attachments?kind=media` projects it and is checked for leaks.
    let png = oversized_rgba_png();
    let (img_id, img_create, img_complete) = upload_and_complete(
        &client,
        &base,
        ws,
        ch,
        &alice.jwt,
        "photo.png",
        "image/png",
        png.clone(),
    )
    .await;
    let (_, img_drive_id, img_sha_db) = read_attachment_row(&su, img_id).await;
    let img_stored = archive.read_stored_bytes(&img_drive_id.unwrap()).await;
    let img_expected_sha = sha256_bytes(&img_stored);
    assert_eq!(img_sha_db.as_deref(), Some(img_expected_sha.as_slice()));

    let img_send = client
        .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(&alice.jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4().to_string(),
            "body": "attached png",
            "attachmentIds": [img_id.to_string()],
        }))
        .send()
        .await
        .expect("send image message");
    assert_eq!(img_send.status().as_u16(), 201);
    let img_send_body = img_send.text().await.expect("img send body");

    let media_resp = client
        .get(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments?kind=media"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("GET attachments?kind=media");
    assert_eq!(media_resp.status().as_u16(), 200);
    let media_body = media_resp.text().await.expect("media body");
    assert!(media_body.contains(&img_id.to_string()));

    // AC 8: 0 completed rows with NULL content_sha256 in this local-archive workspace.
    let null_complete_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment \
          WHERE workspace_id = $1 AND status = 'complete' AND content_sha256 IS NULL",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("count null complete");
    assert_eq!(null_complete_count, 0);

    // AC 1: Zero occurrences of hex or base64 digest on every REST surface, outbox, audit, logs.
    for (label, text) in [
        ("create_upload body", create_body.as_str()),
        ("complete body", complete_body.as_str()),
        ("complete headers", complete_headers.as_str()),
        ("send message body", send_body.as_str()),
        ("list messages body", list_msg_body.as_str()),
        ("HEAD content headers", content_headers.as_str()),
    ] {
        assert_absent_in_text(label, text, &expected_sha);
    }
    for (label, text) in [
        ("img create", &img_create.to_string()),
        ("img complete", &img_complete.to_string()),
        ("img send", &img_send_body),
        ("media list", &media_body),
    ] {
        assert_absent_in_text(label, text, &img_expected_sha);
    }
    let outbox_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("outbox count");
    assert!(outbox_count >= 2, "outbox scan must be non-vacuous");
    assert_no_db_or_log_leak(&su, ws, &expected_sha, &logs).await;
    assert_no_db_or_log_leak(&su, ws, &img_expected_sha, &logs).await;
}

// ---------------------------------------------------------------------------
// Test 2: AC 4 — Google metadata sha256Checksum -> DB value or NULL, 0 downloads
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server"]
async fn google_complete_records_valid_sha256_and_allows_null_when_missing_or_malformed() {
    let _gate = GATE.lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let dir = ArchiveDir::new("google-meta");
    let (base, archive) = start_server(app_pool, &dir).await;
    let client = http_client();

    let ws = seed_workspace(&su, "sha-google").await;
    let alice = seed_human(&su, ws, "alice").await;
    let ch = seed_channel(&su, ws, "public", "drive", &[alice.member_id]).await;

    // Case A: valid 32-byte digest returned by metadata -> stored, 0 content downloads.
    let expected = sha256_bytes(b"google-file-body");
    archive.set_override(MetaOverride {
        sha256: Some(Some(expected)),
        ..MetaOverride::default()
    });
    let (att_ok, _, _) = upload_and_complete(
        &client,
        &base,
        ws,
        ch,
        &alice.jwt,
        "a.txt",
        "text/plain",
        b"google-file-body".to_vec(),
    )
    .await;
    let (status_ok, _, sha_ok) = read_attachment_row(&su, att_ok).await;
    assert_eq!(status_ok, "complete");
    assert_eq!(sha_ok.as_deref(), Some(expected.as_slice()));
    assert_eq!(
        archive.content_reads(),
        0,
        "complete must never download content"
    );

    // Case B: missing/malformed sha256Checksum (DriveFile.sha256 = None) -> NULL, complete succeeds.
    archive.set_override(MetaOverride {
        sha256: Some(None),
        ..MetaOverride::default()
    });
    let (att_null, _, _) = upload_and_complete(
        &client,
        &base,
        ws,
        ch,
        &alice.jwt,
        "b.txt",
        "text/plain",
        b"missing-checksum".to_vec(),
    )
    .await;
    let (status_null, _, sha_null) = read_attachment_row(&su, att_null).await;
    assert_eq!(status_null, "complete");
    assert_eq!(sha_null, None);
    assert_eq!(
        archive.content_reads(),
        0,
        "complete must never download content when checksum is absent"
    );
}

// ---------------------------------------------------------------------------
// Test 3: AC 6 — Failure (size/mime mismatch), concurrent complete, replay immutability
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server"]
async fn failure_concurrent_complete_and_replay_preserve_sha256_invariants() {
    let _gate = GATE.lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let dir = ArchiveDir::new("edge-cases");
    let (base, archive) = start_server(app_pool.clone(), &dir).await;
    let client = http_client();

    let ws = seed_workspace(&su, "sha-edge").await;
    let alice = seed_human(&su, ws, "alice").await;
    let ch = seed_channel(&su, ws, "public", "edge", &[alice.member_id]).await;

    // A. Size mismatch -> 409, status=failed, content_sha256 IS NULL.
    let body_a = b"size-mismatch-payload".to_vec();
    let create_a: Value = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(&alice.jwt)
        .json(&json!({"name": "a.txt", "mime": "text/plain", "size": body_a.len() as i64}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id_a = Uuid::parse_str(create_a["id"].as_str().unwrap()).unwrap();
    client
        .put(create_a["uploadUrl"].as_str().unwrap())
        .header("content-type", "text/plain")
        .body(body_a.clone())
        .send()
        .await
        .unwrap();
    archive.set_override(MetaOverride {
        size_bytes: Some(body_a.len() as i64 + 7),
        ..MetaOverride::default()
    });
    let resp_a = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{id_a}/complete"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_a.status().as_u16(), 409);
    let (st_a, _, sha_a) = read_attachment_row(&su, id_a).await;
    assert_eq!(st_a, "failed");
    assert_eq!(
        sha_a, None,
        "failed size mismatch must leave content_sha256 NULL"
    );

    // B. Mime mismatch -> 409, status=failed, content_sha256 IS NULL.
    archive.set_override(MetaOverride::default());
    let body_b = b"mime-mismatch-payload".to_vec();
    let create_b: Value = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(&alice.jwt)
        .json(&json!({"name": "b.txt", "mime": "text/plain", "size": body_b.len() as i64}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id_b = Uuid::parse_str(create_b["id"].as_str().unwrap()).unwrap();
    client
        .put(create_b["uploadUrl"].as_str().unwrap())
        .header("content-type", "text/plain")
        .body(body_b.clone())
        .send()
        .await
        .unwrap();
    archive.set_override(MetaOverride {
        mime: Some("application/x-msdownload".to_string()),
        ..MetaOverride::default()
    });
    let resp_b = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{id_b}/complete"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_b.status().as_u16(), 409);
    let (st_b, _, sha_b) = read_attachment_row(&su, id_b).await;
    assert_eq!(st_b, "failed");
    assert_eq!(
        sha_b, None,
        "failed mime mismatch must leave content_sha256 NULL"
    );

    // C. Concurrent complete x 2 -> both succeed, single digest equal to stored bytes.
    archive.set_override(MetaOverride::default());
    let body_c = deterministic_bytes(64 * 1024, 0x7343_c0cc_0001);
    let create_c: Value = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(&alice.jwt)
        .json(&json!({
            "name": "concurrent.bin",
            "mime": "application/octet-stream",
            "size": body_c.len() as i64,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id_c = Uuid::parse_str(create_c["id"].as_str().unwrap()).unwrap();
    client
        .put(create_c["uploadUrl"].as_str().unwrap())
        .header("content-type", "application/octet-stream")
        .body(body_c.clone())
        .send()
        .await
        .unwrap();
    let url_c = format!("{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{id_c}/complete");
    let (r1, r2) = tokio::join!(
        client.post(&url_c).bearer_auth(&alice.jwt).send(),
        client.post(&url_c).bearer_auth(&alice.jwt).send(),
    );
    assert_eq!(r1.unwrap().status().as_u16(), 200);
    assert_eq!(r2.unwrap().status().as_u16(), 200);
    let (st_c, drive_c, sha_c) = read_attachment_row(&su, id_c).await;
    assert_eq!(st_c, "complete");
    let stored_c = archive.read_stored_bytes(&drive_c.unwrap()).await;
    let expected_c = sha256_bytes(&stored_c);
    assert_eq!(sha_c.as_deref(), Some(expected_c.as_slice()));

    // D. Replay on already-complete attachment while archive pretends sha256 changed -> NOT overwritten.
    let forged_sha = [0xEEu8; 32];
    assert_ne!(forged_sha, expected_c);
    archive.set_override(MetaOverride {
        sha256: Some(Some(forged_sha)),
        ..MetaOverride::default()
    });
    let replay_resp = client
        .post(&url_c)
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status().as_u16(), 200);
    let (st_replay, _, sha_replay) = read_attachment_row(&su, id_c).await;
    assert_eq!(st_replay, "complete");
    assert_eq!(
        sha_replay.as_deref(),
        Some(expected_c.as_slice()),
        "replay must never overwrite content_sha256"
    );

    // Also prove SQL-level guard (`AND status = 'pending'`) in `settle_upload_in_tx`:
    // calling it directly on an already-complete row must not overwrite content_sha256.
    with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            settle_upload_in_tx(
                conn,
                ws,
                ch,
                id_c,
                alice.member_id,
                None,
                true,
                ("application/octet-stream", body_c.len() as i64),
                ("application/octet-stream", body_c.len() as i64),
                Some(forged_sha),
            )
            .await
        })
    })
    .await
    .expect("settle_upload_in_tx replay");
    let (_, _, sha_after_direct) = read_attachment_row(&su, id_c).await;
    assert_eq!(
        sha_after_direct.as_deref(),
        Some(expected_c.as_slice()),
        "direct settle_upload_in_tx must not overwrite an already-complete row's content_sha256"
    );
}

// ---------------------------------------------------------------------------
// Test 4: AC 5, AC 1, AC 8 — Both server-held-bytes agent picture paths
//         (agent_picture.rs + agent_port_picture.rs) with EXIF JPEG + >1024px PNG
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server and momo-expression-decoder binary"]
async fn agent_picture_and_agent_port_picture_record_stored_bytes_sha256_after_reencode() {
    let _gate = GATE.lock().await;
    require_decoder();
    let logs = capture_logs();
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    let dir = ArchiveDir::new("agent-pics");
    let (base, archive) = start_server(app_pool.clone(), &dir).await;
    let client = http_client();

    let ws = seed_workspace(&su, "sha-agent-pics").await;
    let human = seed_human(&su, ws, "owner").await;
    let agent_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'agent', 'pic-agent', $3)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(format!("pic-agent-{}", &agent_id.simple().to_string()[..8]))
    .execute(&su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(human.member_id)
    .execute(&su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent_id)
    .execute(&su)
    .await
    .expect("seed agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1, $2, $3, false)",
    )
    .bind(agent_id)
    .bind(ws)
    .bind(human.member_id)
    .execute(&su)
    .await
    .expect("seed agent profile");

    let ch = seed_channel(
        &su,
        ws,
        "public",
        "agent-pics",
        &[human.member_id, agent_id],
    )
    .await;

    // Seed hosted connection for Agent Port picture uploads (`agent_port_picture.rs`).
    let connection_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, \
           confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
         VALUES($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, \
           ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write']::text[], $4)",
    )
    .bind(connection_id)
    .bind(ws)
    .bind(agent_id)
    .bind(human.member_id)
    .bind(vec![ch])
    .execute(&su)
    .await
    .expect("seed hosted connection");
    let bearer = format!("momo_agent_v1.{ws}.{}", Uuid::new_v4().simple());
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write']::text[], \
                'sha256 port', 'hosted_active', $4, '/v1/mcp/agent-port', $5) RETURNING id",
    )
    .bind(ws)
    .bind(agent_id)
    .bind(&bearer)
    .bind(connection_id)
    .bind(human.member_id)
    .fetch_one(&su)
    .await
    .expect("seed agent bearer");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, proved_at=now(), \
           proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(ws)
    .bind(connection_id)
    .bind(token_id)
    .bind(agent_id)
    .execute(&su)
    .await
    .expect("activate hosted connection");

    let exif_jpeg = exif_injected_jpeg();
    let big_png = oversized_rgba_png();
    let specimens: [(&str, &[u8]); 2] = [
        ("exif-jpeg", exif_jpeg.as_slice()),
        ("oversized-png", big_png.as_slice()),
    ];

    let mut recorded_digests = Vec::new();

    // Path A: `agent_picture.rs` (`PUT /v1/agent-media/{ws}/{token}`)
    for (label, input_bytes) in specimens {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
        )
        .bind(ch)
        .fetch_one(&su)
        .await
        .unwrap();
        let trigger_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO message(id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
             author_member_id, type, body) VALUES($1, $2, $3, $4, 0, 0, $5, 'text', 'draw')",
        )
        .bind(trigger_id)
        .bind(ws)
        .bind(ch)
        .bind(seq)
        .bind(human.member_id)
        .execute(&su)
        .await
        .unwrap();
        let run_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run(id, workspace_id, agent_member_id, channel_id, trigger_message_id, \
             status, idempotency_key) VALUES($1, $2, $3, $4, $5, 'running'::run_status, $6)",
        )
        .bind(run_id)
        .bind(ws)
        .bind(agent_id)
        .bind(ch)
        .bind(trigger_id)
        .bind(format!("sha256-run-{run_id}"))
        .execute(&su)
        .await
        .unwrap();

        let grant = with_tenant_tx(&worker_pool, ws, move |conn| {
            Box::pin(async move { mint_agent_picture_in_tx(conn, ws, run_id, agent_id).await })
        })
        .await
        .expect("mint tx")
        .expect("grant");

        let resp = client
            .put(format!(
                "{base}{AGENT_MEDIA_PATH_PREFIX}{ws}/{}",
                grant.token
            ))
            .header("content-length", input_bytes.len().to_string())
            .body(input_bytes.to_vec())
            .send()
            .await
            .expect("PUT agent-media");
        assert_eq!(resp.status().as_u16(), 201, "agent_picture {label}");
        let body_text = resp.text().await.unwrap();
        let body_json: Value = serde_json::from_str(&body_text).unwrap();
        let att_id = Uuid::parse_str(body_json["attachmentId"].as_str().unwrap()).unwrap();

        let (status, drive_id, sha_db) = read_attachment_row(&su, att_id).await;
        assert_eq!(status, "complete");
        let stored_bytes = archive.read_stored_bytes(&drive_id.unwrap()).await;
        let stored_sha = sha256_bytes(&stored_bytes);
        let input_sha = sha256_bytes(input_bytes);
        assert_eq!(
            sha_db.as_deref(),
            Some(stored_sha.as_slice()),
            "agent_picture {label}: DB sha256 must match stored bytes"
        );
        assert_ne!(
            stored_sha, input_sha,
            "agent_picture {label}: transformed specimen must differ from raw input sha256"
        );
        assert_absent_in_text(
            &format!("agent_picture {label} response"),
            &body_text,
            &stored_sha,
        );
        recorded_digests.push(stored_sha);
    }

    // Path B: `agent_port_picture.rs` (`PUT /v1/agent-uploads/{ws}/{token}`)
    for (label, input_bytes) in specimens {
        let grant = with_tenant_tx(&app_pool, ws, move |conn| {
            Box::pin(async move {
                issue_agent_upload_in_tx(conn, ws, connection_id, agent_id, ch).await
            })
        })
        .await
        .expect("issue tx")
        .expect("upload grant");

        let resp = client
            .put(format!(
                "{base}{AGENT_UPLOADS_PATH_PREFIX}{ws}/{}",
                grant.token
            ))
            .header("content-length", input_bytes.len().to_string())
            .body(input_bytes.to_vec())
            .send()
            .await
            .expect("PUT agent-uploads");
        assert_eq!(resp.status().as_u16(), 201, "agent_port_picture {label}");
        let body_text = resp.text().await.unwrap();
        let body_json: Value = serde_json::from_str(&body_text).unwrap();
        let att_id = Uuid::parse_str(body_json["attachmentId"].as_str().unwrap()).unwrap();

        let (status, drive_id, sha_db) = read_attachment_row(&su, att_id).await;
        assert_eq!(status, "complete");
        let stored_bytes = archive.read_stored_bytes(&drive_id.unwrap()).await;
        let stored_sha = sha256_bytes(&stored_bytes);
        let input_sha = sha256_bytes(input_bytes);
        assert_eq!(
            sha_db.as_deref(),
            Some(stored_sha.as_slice()),
            "agent_port_picture {label}: DB sha256 must match stored bytes"
        );
        assert_ne!(
            stored_sha, input_sha,
            "agent_port_picture {label}: transformed specimen must differ from raw input sha256"
        );
        assert_absent_in_text(
            &format!("agent_port_picture {label} response"),
            &body_text,
            &stored_sha,
        );
        recorded_digests.push(stored_sha);
    }

    // AC 8: 0 completed rows with NULL content_sha256 across both agent paths.
    let null_complete: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM attachment \
          WHERE workspace_id = $1 AND status = 'complete' AND content_sha256 IS NULL",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(null_complete, 0);

    // AC 1: Zero occurrences of any recorded sha256 in audit_log, outbox, or tracing logs.
    for digest in &recorded_digests {
        assert_no_db_or_log_leak(&su, ws, digest, &logs).await;
    }
}

// ---------------------------------------------------------------------------
// Test 5: AC 7 — Same-file non-disclosure across workspaces & private channels
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
struct NormalizedFlow {
    create_status: u16,
    create_body: Value,
    put_status: u16,
    complete_status: u16,
    complete_body: Value,
    send_status: u16,
    send_body: Value,
    list_status: u16,
    list_count: usize,
    list_attachment: Value,
    bad_mime_status: u16,
    bad_mime_body: Value,
    objects_delta: usize,
}

fn normalize_ids_and_times(mut value: Value, ids_to_scrub: &[String]) -> Value {
    fn walk(val: &mut Value, ids: &[String]) {
        match val {
            Value::Object(map) => {
                for (k, v) in map.iter_mut() {
                    if matches!(
                        k.as_str(),
                        "id" | "attachmentId"
                            | "messageId"
                            | "clientMsgId"
                            | "channelId"
                            | "uploadUrl"
                            | "createdAtMs"
                            | "updatedAtMs"
                            | "hlcTs"
                            | "hlcCount"
                    ) {
                        *v = Value::String(format!("<{k}>"));
                    } else {
                        walk(v, ids);
                    }
                }
            }
            Value::Array(items) => {
                for item in items.iter_mut() {
                    walk(item, ids);
                }
            }
            Value::String(s) => {
                for id in ids {
                    if s == id {
                        *s = "<id>".to_string();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    walk(&mut value, ids_to_scrub);
    value
}

async fn run_probe_flow(
    client: &reqwest::Client,
    base: &str,
    archive: &ControlledArchive,
    ws: Uuid,
    ch: Uuid,
    jwt: &str,
    payload: &[u8],
) -> (NormalizedFlow, String) {
    let before_objs = archive.created_ids().len();

    let create_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "name": "same-file.pdf",
            "mime": "application/pdf",
            "size": payload.len() as i64,
        }))
        .send()
        .await
        .unwrap();
    let create_status = create_resp.status().as_u16();
    let create_raw: Value = create_resp.json().await.unwrap();
    let att_id = create_raw["id"].as_str().unwrap().to_string();
    let upload_url = create_raw["uploadUrl"].as_str().unwrap().to_string();

    let put_resp = client
        .put(&upload_url)
        .header("content-type", "application/pdf")
        .body(payload.to_vec())
        .send()
        .await
        .unwrap();
    let put_status = put_resp.status().as_u16();

    let complete_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/complete"
        ))
        .bearer_auth(jwt)
        .send()
        .await
        .unwrap();
    let complete_status = complete_resp.status().as_u16();
    let complete_raw: Value = complete_resp.json().await.unwrap();

    let send_resp = client
        .post(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4().to_string(),
            "body": "sharing pdf",
            "attachmentIds": [&att_id],
        }))
        .send()
        .await
        .unwrap();
    let send_status = send_resp.status().as_u16();
    let send_raw: Value = send_resp.json().await.unwrap();

    let list_resp = client
        .get(format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"))
        .bearer_auth(jwt)
        .send()
        .await
        .unwrap();
    let list_status = list_resp.status().as_u16();
    let list_raw: Value = list_resp.json().await.unwrap();
    let items = list_raw["messages"].as_array().expect("messages array");
    let list_count = items.len();
    let list_att = items[0]["attachments"].clone();
    assert_eq!(
        list_count, 1,
        "probe channel lists exactly the one sent message"
    );
    assert!(
        list_att.as_array().is_some_and(|a| a.len() == 1),
        "listed message must carry its one attachment, got {list_att}"
    );

    // Error sentence probe (bad mime on create_upload) must also be identical.
    let bad_resp = client
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/uploads"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "name": "same-file.pdf",
            "mime": "not-a-valid-mime",
            "size": payload.len() as i64,
        }))
        .send()
        .await
        .unwrap();
    let bad_mime_status = bad_resp.status().as_u16();
    let bad_mime_body: Value = bad_resp.json().await.unwrap();

    let after_ids = archive.created_ids();
    let objects_delta = after_ids.len() - before_objs;
    let new_drive_id = after_ids.last().cloned().expect("created drive object id");

    let scrub = vec![att_id, ch.to_string()];
    let flow = NormalizedFlow {
        create_status,
        create_body: normalize_ids_and_times(create_raw, &scrub),
        put_status,
        complete_status,
        complete_body: normalize_ids_and_times(complete_raw, &scrub),
        send_status,
        send_body: normalize_ids_and_times(send_raw, &scrub),
        list_status,
        list_count,
        list_attachment: normalize_ids_and_times(list_att, &scrub),
        bad_mime_status,
        bad_mime_body,
        objects_delta,
    };
    (flow, new_drive_id)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server"]
async fn same_file_existence_is_indistinguishable_across_workspaces_and_private_channels() {
    let _gate = GATE.lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let dir = ArchiveDir::new("nondisclosure");
    let (base, archive) = start_server(app_pool, &dir).await;
    let client = http_client();

    let same_payload = deterministic_bytes(4096, 0x7343_5a0e_f11e);

    // Pair 1: Cross-workspace (absent vs present in Workspace B).
    let ws_a = seed_workspace(&su, "nd-ws-a").await;
    let alice = seed_human(&su, ws_a, "alice").await;
    let ch_a1 = seed_channel(&su, ws_a, "public", "a1", &[alice.member_id]).await;
    let ch_a2 = seed_channel(&su, ws_a, "public", "a2", &[alice.member_id]).await;

    let (flow_cross_absent, drive_id_1) = run_probe_flow(
        &client,
        &base,
        &archive,
        ws_a,
        ch_a1,
        &alice.jwt,
        &same_payload,
    )
    .await;
    assert_eq!(flow_cross_absent.objects_delta, 1);

    // Seed identical file in Workspace B.
    let ws_b = seed_workspace(&su, "nd-ws-b").await;
    let bob_b = seed_human(&su, ws_b, "bob-b").await;
    let ch_b = seed_channel(&su, ws_b, "public", "b1", &[bob_b.member_id]).await;
    let (att_b, _, _) = upload_and_complete(
        &client,
        &base,
        ws_b,
        ch_b,
        &bob_b.jwt,
        "same-file.pdf",
        "application/pdf",
        same_payload.clone(),
    )
    .await;
    let (_, _, sha_b) = read_attachment_row(&su, att_b).await;
    assert_eq!(
        sha_b.as_deref(),
        Some(sha256_bytes(&same_payload).as_slice())
    );

    let (flow_cross_present, drive_id_2) = run_probe_flow(
        &client,
        &base,
        &archive,
        ws_a,
        ch_a2,
        &alice.jwt,
        &same_payload,
    )
    .await;
    assert_eq!(flow_cross_present.objects_delta, 1);
    assert_eq!(
        flow_cross_absent, flow_cross_present,
        "cross-workspace presence of identical file must not alter status, response body, error text, or list counts"
    );
    assert_ne!(
        drive_id_1, drive_id_2,
        "storage must create a brand-new object on every upload (no dedup)"
    );

    // Pair 2: Same workspace, private channel where uploader is NOT a member (absent vs present).
    let ws_c = seed_workspace(&su, "nd-ws-priv").await;
    let carol = seed_human(&su, ws_c, "carol").await;
    let dave = seed_human(&su, ws_c, "dave").await;
    let ch_c1 = seed_channel(&su, ws_c, "public", "c1", &[carol.member_id]).await;
    let ch_c2 = seed_channel(&su, ws_c, "public", "c2", &[carol.member_id]).await;
    // Private channel: ONLY dave is a member (carol is NOT a member).
    let ch_priv = seed_channel(&su, ws_c, "private", "secret", &[dave.member_id]).await;

    let (flow_priv_absent, drive_id_3) = run_probe_flow(
        &client,
        &base,
        &archive,
        ws_c,
        ch_c1,
        &carol.jwt,
        &same_payload,
    )
    .await;
    assert_eq!(flow_priv_absent.objects_delta, 1);

    // Dave uploads & completes & posts the exact same bytes into the private channel.
    let (att_priv, _, _) = upload_and_complete(
        &client,
        &base,
        ws_c,
        ch_priv,
        &dave.jwt,
        "same-file.pdf",
        "application/pdf",
        same_payload.clone(),
    )
    .await;
    let (_, _, sha_priv) = read_attachment_row(&su, att_priv).await;
    assert_eq!(
        sha_priv.as_deref(),
        Some(sha256_bytes(&same_payload).as_slice())
    );
    let priv_send = client
        .post(format!(
            "{base}/v1/workspaces/{ws_c}/channels/{ch_priv}/messages"
        ))
        .bearer_auth(&dave.jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4().to_string(),
            "body": "private copy",
            "attachmentIds": [att_priv.to_string()],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(priv_send.status().as_u16(), 201);

    let (flow_priv_present, drive_id_4) = run_probe_flow(
        &client,
        &base,
        &archive,
        ws_c,
        ch_c2,
        &carol.jwt,
        &same_payload,
    )
    .await;
    assert_eq!(flow_priv_present.objects_delta, 1);
    assert_eq!(
        flow_priv_absent, flow_priv_present,
        "presence of identical file in an unreadable private channel must not alter status, response body, error text, or list counts"
    );
    assert_ne!(
        drive_id_3, drive_id_4,
        "storage must create a brand-new object on every upload (no dedup)"
    );
}

// ---------------------------------------------------------------------------
// Test 6: AC 10 — Workspace-wide aggregate measurement only (no channel/member split)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated PG18 server"]
async fn measure_workspace_sha256_coverage_and_duplicate_ratio_totals_only() {
    let _gate = GATE.lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let dir = ArchiveDir::new("measure");
    let (base, _archive) = start_server(app_pool, &dir).await;
    let client = http_client();

    let ws = seed_workspace(&su, "sha-measure").await;
    let u1 = seed_human(&su, ws, "u1").await;
    let u2 = seed_human(&su, ws, "u2").await;
    let ch1 = seed_channel(&su, ws, "public", "m1", &[u1.member_id, u2.member_id]).await;
    let ch2 = seed_channel(&su, ws, "public", "m2", &[u1.member_id, u2.member_id]).await;

    let dup_a = deterministic_bytes(2048, 0x7343_1111);
    let dup_b = deterministic_bytes(3072, 0x7343_2222);
    let uniq_1 = deterministic_bytes(1024, 0x7343_3333);
    let uniq_2 = deterministic_bytes(1536, 0x7343_4444);
    let uniq_3 = deterministic_bytes(2560, 0x7343_5555);

    // 8 completed local uploads: dup_a x3, dup_b x2, 3 unique -> 8/8 filled, 5/8 share a hash (3 extra copies).
    for (ch, user, name, bytes) in [
        (ch1, &u1, "a1.bin", dup_a.clone()),
        (ch1, &u2, "a2.bin", dup_a.clone()),
        (ch2, &u1, "a3.bin", dup_a.clone()),
        (ch1, &u1, "b1.bin", dup_b.clone()),
        (ch2, &u2, "b2.bin", dup_b.clone()),
        (ch1, &u1, "u1.bin", uniq_1),
        (ch2, &u2, "u2.bin", uniq_2),
        (ch2, &u1, "u3.bin", uniq_3),
    ] {
        upload_and_complete(
            &client,
            &base,
            ws,
            ch,
            &user.jwt,
            name,
            "application/octet-stream",
            bytes,
        )
        .await;
    }

    // Query workspace-wide aggregates ONLY (never grouped by channel_id or uploader_member_id).
    let (total_complete, filled_count, distinct_hashes, shared_rows): (i64, i64, i64, i64) =
        sqlx::query_as(
            "WITH ws_att AS ( \
               SELECT content_sha256 \
                 FROM attachment \
                WHERE workspace_id = $1 AND status = 'complete' \
             ), dup_hashes AS ( \
               SELECT content_sha256 \
                 FROM ws_att \
                WHERE content_sha256 IS NOT NULL \
                GROUP BY content_sha256 \
               HAVING count(*) > 1 \
             ) \
             SELECT count(*), \
                    count(content_sha256), \
                    count(DISTINCT content_sha256), \
                    count(*) FILTER (WHERE content_sha256 IN (SELECT content_sha256 FROM dup_hashes)) \
               FROM ws_att",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .expect("workspace-wide sha256 aggregate");

    assert_eq!(total_complete, 8);
    assert_eq!(filled_count, 8);
    assert_eq!(distinct_hashes, 5);
    assert_eq!(shared_rows, 5);

    let filled_pct = (filled_count as f64 / total_complete as f64) * 100.0;
    let shared_pct = (shared_rows as f64 / filled_count as f64) * 100.0;
    let redundant_pct = ((filled_count - distinct_hashes) as f64 / filled_count as f64) * 100.0;
    eprintln!(
        "MEASUREMENT_WS_TOTALS: total_complete={total_complete} filled={filled_count} filled_pct={filled_pct:.1}% distinct_hashes={distinct_hashes} shared_hash_rows={shared_rows} shared_hash_pct={shared_pct:.1}% redundant_copies={} redundant_pct={redundant_pct:.1}%",
        filled_count - distinct_hashes
    );
}
