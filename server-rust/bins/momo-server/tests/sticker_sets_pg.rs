//! #8090 — sticker sets over the real app, real PG18 and the NOBYPASSRLS runtime role (ADR-0218 §23.7). The outbound
//! transport is scripted here; what it refuses by itself (hosts, hops, sizes, time) is proved in `momo-unfurl`.
//!
//! DATABASE_URL=<dedicated DB> cargo test -p momo-server --test momo_server_integration sticker_sets_pg -- --ignored
//!
//! Needs the decoder child: `cargo build -p momo-expressions --bins` first.
#[path = "common/expression_children.rs"]
mod expression_children;

use async_trait::async_trait;
use momo_db::sqlx::{
    self,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use momo_db::stickers::StickerBlocks;
use momo_db::PgPool;
use momo_expressions::sticker_packs::sync_blocks;
use momo_expressions::stickers::{Lock, Stickers};
use momo_server::sticker_sets::{StickerLimits, StickerSets};
use momo_server::{build_app, AppState};
use momo_unfurl::{FetchError, FetchKind, Fetched, UnfurlHttp};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;
use uuid::Uuid;

/// Both servers of a test sign with the same one.
fn signing_key() -> String {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| Uuid::new_v4().to_string()).clone()
}

// ── the source ──────────────────────────────────────────────────────────────

/// Serves files by name. A missing one is a failed fetch. While `gate` is set each answer takes one permit of it.
#[derive(Default)]
struct Source {
    files: Mutex<HashMap<String, Result<Vec<u8>, FetchError>>>,
    calls: Mutex<Vec<(String, FetchKind)>>,
    gate: Mutex<Option<Arc<Semaphore>>>,
}

impl Source {
    fn calls(&self) -> Vec<String> {
        let calls = self.calls.lock().unwrap();
        let last = |url: &String| url.rsplit('/').next().unwrap().to_owned();
        calls.iter().map(|(url, _)| last(url)).collect()
    }
    async fn wait_for_calls(&self, count: usize) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while self.calls().len() < count {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("그림 요청을 기다리다 시간이 지났어요");
    }
    fn put(&self, file: &str, answer: Result<Vec<u8>, FetchError>) {
        self.files.lock().unwrap().insert(file.into(), answer);
    }
    fn hold(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        *self.gate.lock().unwrap() = Some(gate.clone());
        gate
    }
}

#[async_trait]
impl UnfurlHttp for Source {
    async fn fetch(&self, url: &str, kind: FetchKind) -> Result<Fetched, FetchError> {
        self.calls.lock().unwrap().push((url.to_owned(), kind));
        let gate = self.gate.lock().unwrap().clone();
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        let file = url.rsplit('/').next().unwrap();
        let answer = self.files.lock().unwrap().get(file).cloned();
        answer
            .unwrap_or(Err(FetchError::Failed("HTTP 404".into())))
            .map(|body| Fetched {
                final_url: url.to_owned(),
                content_type: "application/octet-stream".into(),
                body,
            })
    }
}

fn picture(n: i32, rev: i32) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    let color = image::Rgba([(n * 40) as u8, (rev * 60) as u8, 90, 255]);
    image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(160, 160, color))
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

/// A set `cats` of `count` pictures, each at `rev` of its number. Its previews are the pictures themselves.
fn cats(source: &Source, revs: &[i32]) -> Stickers {
    let mut previews: BTreeMap<String, Cow<'static, [u8]>> = BTreeMap::new();
    let items: Vec<Value> = revs
        .iter()
        .enumerate()
        .map(|(at, rev)| {
            let no = at as i32 + 1;
            let (bytes, file) = (picture(no, *rev), format!("{no}-{rev}.png"));
            previews.insert(format!("cats/{no}.png"), Cow::Owned(bytes.clone()));
            source.put(&file, Ok(bytes.clone()));
            json!({"no": no, "rev": rev, "name": format!("set_cat_{no}_{rev}"), "displayName": format!("고양이 {no}"),
                   "tags": ["고양이"], "file": file, "bytes": bytes.len(),
                   "sha256": momo_wire::signing::sha256_hex(&bytes), "face": false})
        })
        .collect();
    previews.insert("cats/cover.png".into(), Cow::Owned(picture(1, 1)));
    let lock = json!({"v": 1, "repository": "oort-test/stickers", "blocked": [], "sets": [{
        "id": "cats", "rev": revs.iter().max(), "title": "고양이", "cover": 1, "items": items,
        "rights": {"source": "https://example.com/cats", "holder": "시험", "terms": "CC0-1.0", "notice": "시험 그림"}}]});
    let mut lock = Lock::read(&lock.to_string()).unwrap();
    let mut birds = lock.sets[0].clone();
    birds.id = "birds".into();
    birds.items.truncate(1);
    let first = &mut birds.items[0];
    first.name = "set_bird_1".into();
    first.file = "bird.png".into();
    source.put(&first.file, Ok(picture(1, first.rev)));
    lock.sets.push(birds);
    Stickers::new(lock, previews)
}

// ── the world ───────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
    refresh: String,
}

struct World {
    su: PgPool,
    api: PgPool,
    ws: Uuid,
    owner: Person,
    member: Person,
    guest: Person,
    source: Arc<Source>,
    line: StickerSets,
    http: reqwest::Client,
    base: String,
}

fn url() -> String {
    std::env::var("DATABASE_URL").expect("dedicated DATABASE_URL")
}

async fn role_pool(role: &str) -> PgPool {
    let options: PgConnectOptions = url().parse().unwrap();
    PgPoolOptions::new()
        .max_connections(8)
        .connect_with(options.username(role).password(&format!("{role}_dev_pw")))
        .await
        .unwrap()
}

fn install_roles() {
    let psql = std::env::var("PSQL_BIN").unwrap_or_else(|_| "psql".into());
    assert!(std::process::Command::new(psql)
        .arg(url())
        .args(["--quiet", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-f"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../infra/rust/sql/bootstrap_roles.sql"
        ))
        .output()
        .unwrap()
        .status
        .success());
}

struct Setting {
    enabled: bool,
    fetches: bool,
    blocked: &'static [&'static str],
    limits: StickerLimits,
    picker_limit: u32,
}
impl Default for Setting {
    fn default() -> Self {
        Setting {
            enabled: true,
            fetches: true,
            blocked: &[],
            limits: StickerLimits::default(),
            picker_limit: 60,
        }
    }
}

/// One more server process over the same database: its own line, its own block list.
async fn serve(api: &PgPool, source: &Arc<Source>, stickers: Stickers, with: Setting) -> String {
    serve_with_line(api, source, stickers, with).await.0
}

async fn serve_with_line(
    api: &PgPool,
    source: &Arc<Source>,
    stickers: Stickers,
    with: Setting,
) -> (String, StickerSets) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let stickers = stickers.with_blocks(&StickerBlocks::of(with.blocked));
    let line = StickerSets::new(with.enabled, stickers, with.limits);
    let state = AppState::new(api.clone(), signing_key(), "ws://localhost:1/x".to_string())
        .with_unfurl_http(source.clone())
        .with_unfurl_enabled(with.fetches)
        .with_rate_limit(momo_server::config::RateLimitConfig {
            media_write_per_member_limit: with.picker_limit,
            ..Default::default()
        })
        .with_sticker_sets(line.clone());
    let app = build_app(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, line)
}

async fn workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id,slug,name) VALUES($1,$2,$2)")
        .bind(id)
        .bind(id.to_string())
        .execute(su)
        .await
        .unwrap();
    id
}

async fn person(su: &PgPool, ws: Uuid, role: &str, http: &reqwest::Client, base: &str) -> Person {
    let id = Uuid::new_v4();
    let email = format!("{id}@sticker-sets.test");
    let password = Uuid::new_v4().to_string();
    for (sql, extra) in [
        ("INSERT INTO member(id,workspace_id,kind,display_name,handle) VALUES($1,$2,'human',$3,$3)", id.to_string()),
        ("INSERT INTO workspace_membership(workspace_id,member_id,role) VALUES($2,$1,$3::membership_role)", role.to_owned()),
    ] {
        sqlx::query(sql).bind(id).bind(ws).bind(extra).execute(su).await.unwrap();
    }
    sqlx::query("INSERT INTO human(member_id,workspace_id,email,password_hash) VALUES($1,$2,$3,momo_password_hash($4))")
        .bind(id)
        .bind(ws)
        .bind(&email)
        .bind(&password)
        .execute(su)
        .await
        .unwrap();
    let body: Value = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({"email": email, "password": password, "workspace": ws}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    Person {
        id,
        token: body["accessToken"].as_str().expect("signed in").into(),
        refresh: body["refreshToken"]
            .as_str()
            .expect("a refresh half")
            .into(),
    }
}

/// A fresh workspace on a server offering `revs` (see [`cats`]).
async fn world_with(revs: &[i32], with: Setting) -> World {
    let decoder = expression_children::ready("momo-expression-decoder");
    assert!(
        std::env::var_os("OORT_EXPRESSION_DECODER").is_some() || decoder.is_ok(),
        "cargo build -p momo-expressions --bins first: {decoder:?}"
    );
    static ROLES: std::sync::Once = std::sync::Once::new();
    ROLES.call_once(|| {
        momo_db::migrate::run_migrations(
            &url(),
            &momo_db::migrate::default_migrations_dir(),
            momo_db::migrate::SeedMode::None,
        )
        .unwrap();
        install_roles();
    });
    let su = PgPoolOptions::new()
        .max_connections(4)
        .connect(&url())
        .await
        .unwrap();
    let api = role_pool("momo_app").await;
    let source = Arc::new(Source::default());
    let (base, line) = serve_with_line(&api, &source, cats(&source, revs), with).await;
    let http = reqwest::Client::new();
    let ws = workspace(&su).await;
    World {
        owner: person(&su, ws, "owner", &http, &base).await,
        member: person(&su, ws, "member", &http, &base).await,
        guest: person(&su, ws, "guest", &http, &base).await,
        su,
        api,
        ws,
        source,
        line,
        http,
        base,
    }
}

async fn world(revs: &[i32]) -> World {
    world_with(revs, Setting::default()).await
}

type Answer = (u16, Value);

impl World {
    async fn call(
        &self,
        base: &str,
        who: &str,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Answer {
        let mut request = self
            .http
            .request(
                method.parse().unwrap(),
                format!("{base}/v1/workspaces/{}{path}", self.ws),
            )
            .bearer_auth(who);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status().as_u16();
        let bytes = response.bytes().await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
    async fn image_bytes(&self, base: &str, path: &str) -> (String, Vec<u8>) {
        let response = self
            .http
            .get(format!("{base}/v1/workspaces/{}{path}", self.ws))
            .bearer_auth(&self.owner.token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let mime = response.headers()["content-type"]
            .to_str()
            .unwrap()
            .to_owned();
        let bytes = response.bytes().await.unwrap();
        assert!(mime.starts_with("image/") && !bytes.is_empty());
        (mime, bytes.to_vec())
    }
    async fn get(&self, who: &Person, path: &str) -> Answer {
        self.call(&self.base, &who.token, "GET", path, None).await
    }
    async fn press(&self, who: &Person) -> Answer {
        self.call(
            &self.base,
            &who.token,
            "POST",
            "/sticker-sets/cats/add",
            None,
        )
        .await
    }
    async fn show(&self, who: &Person, shown: bool) -> Answer {
        let body = Some(json!({"inPicker": shown}));
        self.call(
            &self.base,
            &who.token,
            "PUT",
            "/sticker-sets/cats/picker",
            body,
        )
        .await
    }
    /// Progress once nothing is going on any more.
    async fn ended(&self, base: &str) -> Value {
        for _ in 0..600 {
            let path = "/sticker-sets/cats/progress";
            let (status, now) = self.call(base, &self.owner.token, "GET", path, None).await;
            assert_eq!(status, 200, "{now}");
            if now["state"] != "waiting" && now["state"] != "running" {
                return now;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the run never ended");
    }
    /// Press and wait for the end.
    async fn add(&self) -> Value {
        let (status, body) = self.press(&self.member).await;
        assert_eq!(status, 202, "{body}");
        self.ended(&self.base).await
    }
    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.ws)
            .fetch_one(&self.su)
            .await
            .unwrap()
    }
    async fn rows(&self) -> (i64, i64, i64) {
        (
            self.count(
                "SELECT count(*) FROM expression WHERE workspace_id=$1 AND origin->>'kind'='url'",
            )
            .await,
            self.count("SELECT count(*) FROM expression_pack_item WHERE workspace_id=$1")
                .await,
            self.count("SELECT count(*) FROM expression_draft WHERE workspace_id=$1")
                .await,
        )
    }
    async fn expression_of(&self, no: i32, rev: i32) -> Uuid {
        sqlx::query_scalar("SELECT expression_id FROM expression_pack_item WHERE workspace_id=$1 AND pack_id='cats' AND item_no=$2 AND item_rev=$3")
            .bind(self.ws).bind(no).bind(rev).fetch_one(&self.su).await.unwrap()
    }
    async fn version(&self) -> i64 {
        self.count(
            "SELECT COALESCE((SELECT version FROM expression_catalog WHERE workspace_id=$1),0)",
        )
        .await
    }
    /// The notices written after `version`: (type, action, ids), oldest first.
    async fn notices(&self, version: i64) -> Vec<(String, String, Vec<Uuid>)> {
        let rows: Vec<Value> = sqlx::query_scalar(
            "SELECT payload->'data' FROM outbox WHERE workspace_id=$1 AND payload->'data'->>'type' LIKE 'expression.changed%' \
                AND (payload->'data'->>'version')::bigint > $2 ORDER BY id",
        )
        .bind(self.ws)
        .bind(version)
        .fetch_all(&self.su)
        .await
        .unwrap();
        let word = |row: &Value, key: &str| row[key].as_str().unwrap_or_default().to_owned();
        rows.iter()
            .map(|row| {
                let ids = row["expressionIds"].as_array().into_iter().flatten();
                let ids = ids
                    .map(|id| id.as_str().unwrap().parse().unwrap())
                    .collect();
                (word(row, "type"), word(row, "action"), ids)
            })
            .collect()
    }
    /// A message in a fresh channel the member is in.
    async fn message(&self) -> Uuid {
        let (status, made) = self
            .call(
                &self.base,
                &self.owner.token,
                "POST",
                "/channels",
                Some(json!({"name": format!("c-{}", Uuid::new_v4().simple()), "kind": "public"})),
            )
            .await;
        assert!(status < 300, "{made}");
        let channel = made["id"]
            .as_str()
            .or(made["channel"]["id"].as_str())
            .unwrap()
            .to_owned();
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": ":set_cat_1_1:"});
        let (status, sent) = self
            .call(
                &self.base,
                &self.owner.token,
                "POST",
                &format!("/channels/{channel}/messages"),
                Some(body),
            )
            .await;
        assert!(status < 300, "{sent}");
        sent["id"]
            .as_str()
            .or(sent["message"]["id"].as_str())
            .unwrap()
            .parse()
            .unwrap()
    }
}

fn names(list: &Value) -> Vec<String> {
    let items = list["items"].as_array().unwrap().iter();
    items
        .map(|item| item["name"].as_str().unwrap().to_owned())
        .collect()
}

// ── §23.7, a line at a time ─────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_set_is_ordinary_registrations_by_the_person_who_pressed() {
    let w = world(&[1, 1, 1]).await;
    let before = w.version().await;
    let end = w.add().await;
    assert_eq!(
        (&end["state"], &end["added"], &end["total"]),
        (&json!("done"), &json!(3), &json!(3)),
        "{end}"
    );
    assert_eq!(w.rows().await, (3, 3, 0), "no draft is left behind");
    let (_, list) = w.get(&w.owner, "/expressions").await;
    let first = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "set_cat_1_1")
        .unwrap();
    assert_eq!(first["createdBy"], json!(w.member.id));
    assert_eq!(first["kind"], "sticker");
    assert_eq!(
        first["origin"]["sourceUrl"],
        "https://github.com/oort-test/stickers/releases/download/stickers-cats-1/1-1.png"
    );
    // One version and one pair of notices for each picture (§23.2 7).
    assert_eq!(w.version().await, before + 3);
    let said: Vec<String> = w
        .notices(before)
        .await
        .into_iter()
        .map(|n| n.0 + &n.1)
        .collect();
    assert_eq!(
        said,
        ["expression.changed.detailcreated", "expression.changed"].repeat(3)
    );
    let kinds = w.source.calls.lock().unwrap().clone();
    for (at, (_, kind)) in kinds.iter().enumerate() {
        let max_bytes = picture(at as i32 + 1, 1).len() as u32;
        assert_eq!(*kind, FetchKind::Sticker { max_bytes });
    }
    // Another workspace has none of it, and cannot read it through the tenant role.
    let other = workspace(&w.su).await;
    let seen: i64 = momo_db::with_tenant_tx(&w.api, other, |conn| {
        Box::pin(async move {
            Ok::<_, momo_db::DbError>(
                sqlx::query_scalar("SELECT (SELECT count(*) FROM expression_pack) + (SELECT count(*) FROM expression_pack_item)")
                    .fetch_one(conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    assert_eq!(seen, 0);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn two_servers_adding_the_same_set_at_once_make_one_row_for_each_picture() {
    let w = world(&[1, 1]).await;
    let gate = w.source.hold();
    assert_eq!(w.press(&w.member).await.0, 202);
    assert_eq!(
        w.press(&w.owner).await.0,
        202,
        "a second press joins the first"
    );
    w.source.wait_for_calls(1).await;
    assert_eq!(
        w.line.run_of(w.ws, "cats").id,
        1,
        "한 서버에서는 한 번만 시작해요"
    );
    assert_eq!(w.source.calls(), ["1-1.png"]);
    let second = serve(
        &w.api,
        &w.source,
        cats(&w.source, &[1, 1]),
        Setting::default(),
    )
    .await;
    let pressed = w
        .call(
            &second,
            &w.owner.token,
            "POST",
            "/sticker-sets/cats/add",
            None,
        )
        .await;
    assert_eq!(pressed.0, 202);
    // Both servers hold the same picture, decided and not yet registered.
    w.source.wait_for_calls(2).await;
    gate.add_permits(100);
    for base in [&w.base, &second] {
        let end = w.ended(base).await;
        assert_eq!(
            (&end["state"], &end["added"]),
            (&json!("done"), &json!(2)),
            "{end}"
        );
        assert_eq!(
            (&end["nameTaken"], &end["failed"]),
            (&json!(0), &json!(0)),
            "{end}"
        );
    }
    assert_eq!(w.source.calls()[..2], ["1-1.png", "1-1.png"]);
    assert_eq!(w.rows().await, (2, 2, 0));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_first_registration_shows_the_pack_and_picture_together() {
    let w = world(&[1]).await;
    let gate = w.source.hold();
    assert_eq!(w.press(&w.member).await.0, 202);
    w.source.wait_for_calls(1).await;
    let read = || async {
        let (status, body) = w.get(&w.owner, "/sticker-sets").await;
        assert_eq!(status, 200);
        let set = &body["sets"][0];
        let added = set["added"].as_u64().unwrap();
        assert_eq!(
            set["inPicker"],
            if added == 0 { Value::Null } else { json!(true) },
            "{set}"
        );
        added
    };
    assert_eq!(read().await, 0);
    gate.add_permits(1);
    tokio::time::timeout(Duration::from_secs(10), async {
        while read().await == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(read().await, 1);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn pressing_again_brings_only_what_is_missing() {
    let w = world(&[1, 1, 1]).await;
    w.source.put("2-1.png", Err(FetchError::Timeout));
    let end = w.add().await;
    assert_eq!(
        (&end["added"], &end["failed"]),
        (&json!(2), &json!(1)),
        "{end}"
    );
    w.source.put("2-1.png", Ok(picture(2, 1)));
    let asked = w.source.calls().len();
    let end = w.add().await;
    assert_eq!(
        (&end["added"], &end["failed"]),
        (&json!(3), &json!(0)),
        "{end}"
    );
    assert_eq!(w.source.calls()[asked..], ["2-1.png"]);
    assert_eq!(w.rows().await, (3, 3, 0));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_right_lost_during_a_fetch_stops_registration() {
    for lost in ["signed out", "left", "guest", "admins only"] {
        let w = world(&[1, 1]).await;
        let gate = w.source.hold();
        assert_eq!(w.press(&w.member).await.0, 202);
        w.source.wait_for_calls(1).await;
        let sql = match lost {
            "signed out" => {
                let response = w
                    .http
                    .post(format!("{}/v1/auth/logout", w.base))
                    .bearer_auth(&w.member.token)
                    .json(&json!({"refreshToken": w.member.refresh}))
                    .send()
                    .await
                    .unwrap();
                assert!(response.status().is_success(), "{}", response.status());
                "SELECT 1 WHERE $1::uuid IS NOT NULL AND $2::uuid IS NOT NULL"
            }
            "left" => "UPDATE member SET status='suspended' WHERE workspace_id=$1 AND id=$2",
            "guest" => "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
            _ => "UPDATE expression_catalog SET add_policy='admins' WHERE workspace_id=$1 AND $2::uuid IS NOT NULL",
        };
        sqlx::query(sql)
            .bind(w.ws)
            .bind(w.member.id)
            .execute(&w.su)
            .await
            .unwrap();
        gate.add_permits(100);
        let end = w.ended(&w.base).await;
        assert_eq!(
            (&end["state"], &end["reason"]),
            (&json!("stopped"), &json!("not_allowed")),
            "{lost}: {end}"
        );
        assert_eq!(w.rows().await, (0, 0, 0), "{lost}");
        assert_eq!(
            w.source.calls().len(),
            1,
            "{lost}: nothing is asked for after it"
        );
        assert_eq!(
            w.count("SELECT count(*) FROM expression_pack WHERE workspace_id=$1")
                .await,
            0,
            "{lost}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_session_ended_in_the_line_makes_no_picture_request() {
    let w = world(&[1]).await;
    let gate = w.source.hold();
    assert_eq!(
        w.call(
            &w.base,
            &w.owner.token,
            "POST",
            "/sticker-sets/birds/add",
            None
        )
        .await
        .0,
        202
    );
    w.source.wait_for_calls(1).await;
    let (status, queued) = w.press(&w.member).await;
    assert_eq!((status, &queued["state"]), (202, &json!("waiting")));
    let logout = w
        .http
        .post(format!("{}/v1/auth/logout", w.base))
        .bearer_auth(&w.member.token)
        .json(&json!({"refreshToken": w.member.refresh}))
        .send()
        .await
        .unwrap();
    assert!(logout.status().is_success());
    gate.add_permits(10);
    let end = w.ended(&w.base).await;
    assert_eq!(w.source.calls(), ["bird.png"]);
    assert_eq!(end["reason"], "not_allowed");
    assert_eq!(end["added"], 0);
    assert_eq!(w.rows().await, (1, 1, 0));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn two_sets_in_one_workspace_share_the_first_picture_deadline() {
    let w = world_with(
        &[1],
        Setting {
            limits: StickerLimits {
                at_once: 1,
                wait: Duration::from_secs(2),
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .await;
    let ws = workspace(&w.su).await;
    let other = person(&w.su, ws, "owner", &w.http, &w.base).await;
    let gate = w.source.hold();
    assert_eq!(
        w.call(
            &w.base,
            &w.owner.token,
            "POST",
            "/sticker-sets/birds/add",
            None
        )
        .await
        .0,
        202
    );
    w.source.wait_for_calls(1).await;
    let (_, queued) = w.press(&w.member).await;
    assert_eq!(queued["state"], "waiting");
    let start = tokio::time::Instant::now();
    // 첫 세트가 자리를 놓으면 다른 공간이 먼저 받아 가요.
    let response = w
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/sticker-sets/cats/add",
            w.base
        ))
        .bearer_auth(&other.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 202);
    tokio::time::sleep_until(start + Duration::from_millis(1200)).await;
    gate.add_permits(1);
    w.source.wait_for_calls(2).await;
    let progress = || w.get(&w.owner, "/sticker-sets/cats/progress");
    assert_eq!(progress().await.1["state"], "running");
    tokio::time::sleep_until(start + Duration::from_millis(2500)).await;
    let (_, end) = progress().await;
    assert_eq!(end["reason"], "waited_too_long", "{end}");
    assert_eq!(w.source.calls(), ["bird.png", "1-1.png"]);
    gate.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), async {
        while w.line.run_of(ws, "cats").state == momo_server::sticker_sets::RunState::Running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn picker_changes_spend_one_member_budget_in_both_directions() {
    let w = world_with(
        &[1],
        Setting {
            picker_limit: 2,
            ..Default::default()
        },
    )
    .await;
    w.add().await;
    assert_eq!(w.show(&w.member, false).await.0, 200);
    assert_eq!(w.show(&w.member, true).await.0, 200);
    let version = w.version().await;
    assert_eq!(w.show(&w.member, false).await.0, 429);
    assert_eq!(w.version().await, version);
    assert_eq!(w.show(&w.owner, false).await.0, 200);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_set_that_waits_too_long_is_let_go_without_a_request() {
    let limits = StickerLimits {
        at_once: 1,
        wait: Duration::from_millis(300),
        ..StickerLimits::default()
    };
    let w = world_with(
        &[1],
        Setting {
            limits,
            ..Setting::default()
        },
    )
    .await;
    let gate = w.source.hold();
    assert_eq!(w.press(&w.member).await.0, 202);
    w.source.wait_for_calls(1).await;
    // The one place of the server is taken; a set of another workspace waits for it.
    let ws = workspace(&w.su).await;
    let stranger = person(&w.su, ws, "owner", &w.http, &w.base).await;
    let at = |what: &str| format!("{}/v1/workspaces/{ws}/sticker-sets/cats/{what}", w.base);
    let pressed = w
        .http
        .post(at("add"))
        .bearer_auth(&stranger.token)
        .send()
        .await
        .unwrap();
    assert_eq!(pressed.status(), 202);
    tokio::time::sleep(Duration::from_millis(900)).await;
    let now: Value = w
        .http
        .get(at("progress"))
        .bearer_auth(&stranger.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        (&now["state"], &now["reason"]),
        (&json!("stopped"), &json!("waited_too_long")),
        "{now}"
    );
    assert_eq!(w.source.calls().len(), 1);
    gate.add_permits(10);
    assert_eq!(w.ended(&w.base).await["state"], "done");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn with_999_there_one_of_two_gets_in() {
    let w = world(&[1, 1]).await;
    sqlx::query("INSERT INTO expression(workspace_id,name,display_name,tags,origin,created_by,version) \
                 SELECT $1,'filler_'||n,'filler','[]','{\"kind\":\"upload\",\"sourceUrl\":null,\"prompt\":null}',$2,1 FROM generate_series(1,999) n")
        .bind(w.ws).bind(w.owner.id).execute(&w.su).await.unwrap();
    let end = w.add().await;
    assert_eq!(
        (&end["state"], &end["reason"], &end["added"]),
        (&json!("stopped"), &json!("workspace_full"), &json!(1)),
        "{end}"
    );
    assert_eq!(w.rows().await, (1, 1, 0));
    assert_eq!(
        w.count("SELECT count(*) FROM expression WHERE workspace_id=$1")
            .await,
        1000
    );
    assert_eq!(
        w.source.calls(),
        ["1-1.png"],
        "there is no request for a picture that cannot get in"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn other_bytes_than_the_list_says_add_nothing() {
    let w = world(&[1, 1, 1, 1]).await;
    let mut same_length = picture(1, 1);
    *same_length.last_mut().unwrap() ^= 1;
    w.source.put("1-1.png", Ok(same_length));
    let mut longer = picture(2, 1);
    longer.push(0);
    w.source.put("2-1.png", Ok(longer));
    w.source.put("3-1.png", Err(FetchError::TooLarge));
    w.source.put("4-1.png", Err(FetchError::Blocked));
    let end = w.add().await;
    assert_eq!(
        (&end["state"], &end["added"], &end["failed"]),
        (&json!("done"), &json!(0), &json!(4)),
        "{end}"
    );
    assert_eq!(w.rows().await, (0, 0, 0));
    assert_eq!(w.version().await, 0, "nothing was announced");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_source_that_is_gone_is_given_up_after_three() {
    let w = world(&[1, 1, 1, 1, 1]).await;
    w.source.files.lock().unwrap().clear();
    let end = w.add().await;
    assert_eq!(
        (&end["state"], &end["reason"]),
        (&json!("stopped"), &json!("source_unavailable")),
        "{end}"
    );
    assert_eq!(w.source.calls().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_deleted_picture_and_a_taken_name_do_not_come_back() {
    let w = world(&[1, 1, 1]).await;
    sqlx::query("INSERT INTO expression(workspace_id,name,display_name,tags,origin,created_by,version,status) \
                 VALUES($1,'set_cat_2_1','other','[]','{\"kind\":\"upload\",\"sourceUrl\":null,\"prompt\":null}',$2,1,'hidden')")
        .bind(w.ws).bind(w.owner.id).execute(&w.su).await.unwrap();
    let end = w.add().await;
    assert_eq!(
        (&end["added"], &end["nameTaken"]),
        (&json!(2), &json!(1)),
        "{end}"
    );
    let gone = w.expression_of(3, 1).await;
    let (status, _) = w
        .call(
            &w.base,
            &w.owner.token,
            "DELETE",
            &format!("/expressions/{gone}"),
            None,
        )
        .await;
    assert_eq!(status, 200);
    let asked = w.source.calls().len();
    let end = w.add().await;
    assert_eq!(
        (&end["added"], &end["nameTaken"], &end["deleted"]),
        (&json!(1), &json!(1), &json!(1)),
        "{end}"
    );
    // Nor with the next edition of it, under its new name.
    let next = serve(
        &w.api,
        &w.source,
        cats(&w.source, &[1, 1, 2]),
        Setting::default(),
    )
    .await;
    assert_eq!(
        w.call(
            &next,
            &w.member.token,
            "POST",
            "/sticker-sets/cats/add",
            None
        )
        .await
        .0,
        202
    );
    let end = w.ended(&next).await;
    assert_eq!(
        (&end["added"], &end["deleted"]),
        (&json!(1), &json!(1)),
        "{end}"
    );
    assert_eq!(w.source.calls().len(), asked, "nothing was asked for");
    assert_eq!(
        w.count("SELECT count(*) FROM expression WHERE workspace_id=$1")
            .await,
        3
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_set_taken_out_leaves_the_picker_and_nothing_else() {
    let w = world(&[1, 1]).await;
    assert_eq!(w.show(&w.member, false).await.0, 404, "never added");
    w.add().await;
    let (one, two) = (w.expression_of(1, 1).await, w.expression_of(2, 1).await);
    let message = w.message().await;
    let (_, list) = w.get(&w.guest, "/expressions").await;
    let sha = list["items"][0]["media"]["large"]["sha256"]
        .as_str()
        .unwrap()
        .to_owned();
    let before = w.version().await;
    assert_eq!(w.show(&w.guest, false).await.0, 403);
    assert_eq!(w.show(&w.member, false).await.0, 200);
    assert_eq!(w.show(&w.member, false).await.0, 200, "twice is once");
    let mut both = vec![one, two];
    both.sort();
    assert_eq!(
        w.notices(before).await,
        [
            (
                "expression.changed.detail".into(),
                "edited".into(),
                both.clone()
            ),
            ("expression.changed".into(), String::new(), vec![])
        ]
    );
    let (_, delta) = w
        .get(&w.guest, &format!("/expressions?since={before}"))
        .await;
    assert_eq!(delta["items"].as_array().unwrap().len(), 2, "{delta}");
    assert!(delta["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["status"] == "active"));
    let (_, sets) = w.get(&w.guest, "/sticker-sets").await;
    assert_eq!(
        (&sets["sets"][0]["inPicker"], &sets["outOfPicker"]),
        (&json!(false), &json!(both)),
        "{sets}"
    );
    // What was sent is still drawn, and the name still works.
    let path = format!("/expressions/{one}/image?size=large&v={sha}");
    assert_eq!(w.get(&w.guest, &path).await.0, 200);
    let reaction = format!("/messages/{message}/reactions/%3Aset_cat_1_1%3A");
    assert_eq!(
        w.call(&w.base, &w.owner.token, "PUT", &reaction, None)
            .await
            .0,
        200
    );
    // Adding the set again shows it again and asks for nothing.
    let asked = w.source.calls().len();
    w.add().await;
    let (_, sets) = w.get(&w.guest, "/sticker-sets").await;
    assert_eq!(
        (&sets["sets"][0]["inPicker"], &sets["outOfPicker"]),
        (&json!(true), &json!([])),
        "{sets}"
    );
    assert_eq!(w.source.calls().len(), asked);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_new_edition_is_a_new_row_and_the_old_one_only_leaves_the_picker() {
    let w = world(&[1, 1]).await;
    w.add().await;
    let old = w.expression_of(2, 1).await;
    let next = serve(
        &w.api,
        &w.source,
        cats(&w.source, &[1, 2, 2]),
        Setting::default(),
    )
    .await;
    let (_, sets) = w
        .call(&next, &w.member.token, "GET", "/sticker-sets", None)
        .await;
    assert_eq!(
        (
            &sets["sets"][0]["added"],
            &sets["sets"][0]["items"][1]["state"]
        ),
        (&json!(1), &json!("available")),
        "{sets}"
    );
    assert_eq!(
        sets["outOfPicker"],
        json!([]),
        "nothing changes until somebody asks for it"
    );
    assert_eq!(
        w.call(
            &next,
            &w.member.token,
            "POST",
            "/sticker-sets/cats/add",
            None
        )
        .await
        .0,
        202
    );
    let end = w.ended(&next).await;
    assert_eq!(end["added"], 3, "{end}");
    assert_eq!(w.rows().await, (4, 4, 0));
    let (_, sets) = w
        .call(&next, &w.member.token, "GET", "/sticker-sets", None)
        .await;
    assert_eq!(sets["outOfPicker"], json!([old]));
    let (_, list) = w.get(&w.owner, "/expressions").await;
    assert!(
        names(&list).contains(&"set_cat_2_1".to_owned()),
        "the old one is still drawn where it was sent"
    );
    // Clearing the old one away says nothing about the new one.
    let path = format!("/expressions/{old}");
    let (status, _) = w.call(&w.base, &w.owner.token, "DELETE", &path, None).await;
    assert_eq!(status, 200);
    let asked = w.source.calls().len();
    let (_, sets) = w
        .call(&next, &w.member.token, "GET", "/sticker-sets", None)
        .await;
    assert_eq!(
        (
            &sets["sets"][0]["added"],
            &sets["sets"][0]["items"][1]["state"]
        ),
        (&json!(3), &json!("added")),
        "{sets}"
    );
    let again = w
        .call(
            &next,
            &w.member.token,
            "POST",
            "/sticker-sets/cats/add",
            None,
        )
        .await;
    assert_eq!(again.0, 202);
    let end = w.ended(&next).await;
    assert_eq!(
        (&end["added"], &end["deleted"]),
        (&json!(3), &json!(0)),
        "{end}"
    );
    assert_eq!(w.source.calls().len(), asked);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_blocked_picture_is_gone_from_every_workspace_and_open_apps_hear_it_once() {
    let w = world(&[1, 1]).await;
    w.add().await;
    let (one, two) = (w.expression_of(1, 1).await, w.expression_of(2, 1).await);
    let message = w.message().await;
    let reaction = format!("/messages/{message}/reactions/%3Aset_cat_1_1%3A");
    assert_eq!(
        w.call(&w.base, &w.owner.token, "PUT", &reaction, None)
            .await
            .0,
        200
    );
    let (_, list) = w.get(&w.owner, "/expressions").await;
    let media = &list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == json!(one))
        .unwrap()["media"];
    let before = w.version().await;
    // The operator names the picture and the api starts again with it. No row was touched.
    let with = Setting {
        blocked: &["cats/1"],
        ..Setting::default()
    };
    let closed = serve(&w.api, &w.source, cats(&w.source, &[1, 1]), with).await;
    let get = |path: String| {
        let (w, closed) = (&w, &closed);
        async move { w.call(closed, &w.owner.token, "GET", &path, None).await }
    };
    for size in ["small", "large", "thumb"] {
        let sha = media[size]["sha256"].as_str().unwrap();
        let path = format!("/expressions/{one}/image?size={size}&v={sha}");
        assert_eq!(w.get(&w.owner, &path).await.0, 200);
        assert_eq!(get(path).await.0, 404, "{size}");
    }
    assert_eq!(names(&get("/expressions".into()).await.1), ["set_cat_2_1"]);
    for path in [
        "/sticker-sets/cats/preview?item=1",
        "/sticker-sets/cats/preview",
    ] {
        assert_eq!(w.get(&w.owner, path).await.0, 200);
        assert_eq!(get(path.into()).await.0, 404, "{path}");
    }
    assert_eq!(
        get("/sticker-sets".into()).await.1["sets"][0]["items"][0]["state"],
        "blocked"
    );
    // The reaction that is there can go; a new one cannot come.
    let react = |method: &'static str| w.call(&closed, &w.owner.token, method, &reaction, None);
    assert_eq!(react("DELETE").await.0, 200);
    assert_eq!(react("PUT").await.0, 404);
    // An answer to a change says it too, and a report undone at the desk does not open it.
    let patch = Some(json!({"displayName": "새 이름"}));
    let (_, changed) = w
        .call(
            &closed,
            &w.owner.token,
            "PATCH",
            &format!("/expressions/{one}"),
            patch,
        )
        .await;
    assert_eq!(
        (
            &changed["expression"]["status"],
            &changed["expression"]["media"]
        ),
        (&json!("hidden"), &Value::Null),
        "{changed}"
    );
    let mut su = w.su.acquire().await.unwrap();
    for sql in [
        "SET session_replication_role = replica",
        "UPDATE expression SET status='hidden' WHERE name='set_cat_1_1'",
        "UPDATE expression SET status='active' WHERE name='set_cat_1_1'",
        "SET session_replication_role = origin",
    ] {
        sqlx::query(sql).execute(&mut *su).await.unwrap();
    }
    drop(su);
    assert_eq!(names(&get("/expressions".into()).await.1), ["set_cat_2_1"]);

    // The sweep: every workspace once, whoever they are, and the row's own status is left alone.
    let other = workspace(&w.su).await;
    sqlx::query("INSERT INTO expression_catalog(workspace_id) VALUES($1)")
        .bind(other)
        .execute(&w.su)
        .await
        .unwrap();
    let (read, write) = (
        role_pool("momo_notifier").await,
        role_pool("momo_app").await,
    );
    let blocks = StickerBlocks::of(["cats/1"]);
    let at = w.version().await;
    let synced = sync_blocks(&read, &write, &blocks).await.unwrap();
    assert!(
        synced.workspaces >= 2 && synced.failed.is_empty(),
        "{synced:?}"
    );
    let pair = |action: &str| {
        vec![
            (
                "expression.changed.detail".to_owned(),
                action.to_owned(),
                vec![one],
            ),
            ("expression.changed".to_owned(), String::new(), vec![]),
        ]
    };
    assert_eq!(w.notices(at).await, pair("hidden"));
    assert_eq!(w.version().await, at + 1);
    sync_blocks(&read, &write, &blocks).await.unwrap();
    assert_eq!(w.version().await, at + 1, "told once");
    // notifier만 먼저 새 목록을 알아도 기존 API가 같은 그림을 막아요.
    assert_eq!(
        names(&w.get(&w.owner, "/expressions").await.1),
        ["set_cat_2_1"]
    );
    let (_, delta) = w.get(&w.owner, &format!("/expressions?since={at}")).await;
    assert_eq!(delta["items"][0]["status"], "hidden");
    assert_eq!(delta["items"][0]["media"], Value::Null);
    let sha = media["large"]["sha256"].as_str().unwrap();
    for path in [
        &format!("/expressions/{one}/image?size=large&v={sha}"),
        "/sticker-sets/cats/preview",
        "/sticker-sets/cats/preview?item=1",
    ] {
        assert_eq!(w.get(&w.owner, path).await.0, 404, "{path}");
    }
    assert_eq!(
        w.call(&w.base, &w.owner.token, "PUT", &reaction, None)
            .await
            .0,
        404
    );
    let (_, shelf) = w.get(&w.owner, "/sticker-sets").await;
    assert_eq!(shelf["sets"][0]["items"][0]["state"], "blocked");
    assert_eq!(shelf["sets"][0]["added"], 1);
    assert_eq!(w.add().await["blocked"], 1);
    let mixed = serve(
        &w.api,
        &w.source,
        cats(&w.source, &[1, 1]),
        Setting {
            blocked: &["cats/2"],
            ..Default::default()
        },
    )
    .await;
    let (status, list) = w
        .call(&mixed, &w.owner.token, "GET", "/expressions", None)
        .await;
    assert_eq!(status, 200);
    assert!(names(&list).is_empty());
    let quiet: i64 =
        sqlx::query_scalar("SELECT version FROM expression_catalog WHERE workspace_id=$1")
            .bind(other)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(quiet, 0, "a workspace without the picture hears nothing");
    assert_eq!(
        w.count("SELECT count(*) FROM expression WHERE workspace_id=$1 AND status='active'")
            .await,
        2
    );
    let named: i64 = w.count("SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='expression.sticker_blocked' AND actor_member_id IS NULL").await;
    assert_eq!(named, 1, "recorded, and by nobody of the workspace");
    // An app that reads what changed is told the picture is hidden; the deleted one stays deleted.
    let (status, _) = w
        .call(
            &closed,
            &w.owner.token,
            "DELETE",
            &format!("/expressions/{two}"),
            None,
        )
        .await;
    assert_eq!(status, 200);
    let (_, delta) = get(format!("/expressions?since={before}")).await;
    let said: BTreeMap<String, (Value, Value)> = delta["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["name"].as_str().unwrap().into(),
                (i["status"].clone(), i["media"].clone()),
            )
        })
        .collect();
    assert_eq!(said["set_cat_1_1"], (json!("hidden"), Value::Null));
    assert_eq!(said["set_cat_2_1"], (json!("deleted"), Value::Null));

    // Let go again: `edited`, once, and the picture is back.
    let at = w.version().await;
    sync_blocks(&read, &write, &StickerBlocks::default())
        .await
        .unwrap();
    assert_eq!(w.notices(at).await, pair("edited"));
    assert!(names(&get("/expressions".into()).await.1).is_empty());
    assert_eq!(
        names(&w.get(&w.owner, "/expressions").await.1),
        ["set_cat_1_1"]
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_blocked_picture_is_not_added() {
    let w = world_with(
        &[1, 1],
        Setting {
            blocked: &["cats/1"],
            ..Setting::default()
        },
    )
    .await;
    let end = w.add().await;
    assert_eq!(
        (&end["added"], &end["blocked"]),
        (&json!(1), &json!(1)),
        "{end}"
    );
    assert_eq!(w.source.calls(), ["2-1.png"]);
    assert_eq!(w.rows().await, (1, 1, 0));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn with_the_switch_off_the_doors_are_gone_and_the_pictures_are_not() {
    let w = world(&[1]).await;
    w.add().await;
    let id = w.expression_of(1, 1).await;
    let (_, before) = w.get(&w.owner, "/expressions").await;
    let sha = before["items"][0]["media"]["large"]["sha256"]
        .as_str()
        .unwrap();
    let path = format!("/expressions/{id}/image?size=large&v={sha}");
    let original = w.image_bytes(&w.base, &path).await;
    assert_eq!(momo_wire::signing::sha256_hex(&original.1), sha);
    let with = Setting {
        enabled: false,
        ..Setting::default()
    };
    let off = serve(&w.api, &w.source, cats(&w.source, &[1]), with).await;
    for (method, path) in [
        ("GET", "/sticker-sets"),
        ("POST", "/sticker-sets/cats/add"),
        ("GET", "/sticker-sets/cats/progress"),
        ("PUT", "/sticker-sets/cats/picker"),
        ("GET", "/sticker-sets/cats/preview"),
    ] {
        let body = (method == "PUT").then(|| json!({"inPicker": false}));
        assert_eq!(
            w.call(&off, &w.owner.token, method, path, body).await.0,
            404,
            "{method} {path}"
        );
    }
    let (_, list) = w
        .call(&off, &w.owner.token, "GET", "/expressions", None)
        .await;
    assert_eq!(names(&list), ["set_cat_1_1"]);
    assert_eq!(list["items"][0]["media"], before["items"][0]["media"]);
    assert_eq!(w.image_bytes(&off, &path).await, original);
    let report = Some(json!({"reason": "copyright"}));
    let (status, said) = w
        .call(
            &off,
            &w.guest.token,
            "POST",
            &format!("/expressions/{id}/report"),
            report,
        )
        .await;
    assert_eq!(
        (status, &said["expression"]["status"]),
        (200, &json!("hidden")),
        "{said}"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn a_server_that_fetches_nothing_says_so_and_changes_nothing() {
    let w = world_with(
        &[1],
        Setting {
            fetches: false,
            ..Setting::default()
        },
    )
    .await;
    let (status, body) = w.press(&w.member).await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (503, &json!("sticker_source_unavailable")),
        "{body}"
    );
    assert_eq!(
        w.get(&w.member, "/sticker-sets/cats/preview?item=1")
            .await
            .0,
        200
    );
    assert_eq!(
        w.get(&w.member, "/sticker-sets").await.1["sourceAvailable"],
        false
    );
    assert_eq!((w.rows().await, w.version().await), ((0, 0, 0), 0));
    assert!(w.source.calls().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn only_a_person_who_may_add_gets_past_the_doors() {
    let w = world(&[1]).await;
    assert_eq!(w.press(&w.guest).await.0, 403);
    assert_eq!(w.get(&w.guest, "/sticker-sets/cats/preview").await.0, 403);
    assert_eq!(w.get(&w.guest, "/sticker-sets/cats/progress").await.0, 403);
    assert_eq!(w.get(&w.guest, "/sticker-sets").await.1["canAdd"], false);
    sqlx::query("INSERT INTO expression_catalog(workspace_id,add_policy) VALUES($1,'admins') ON CONFLICT (workspace_id) DO UPDATE SET add_policy='admins'")
        .bind(w.ws).execute(&w.su).await.unwrap();
    assert_eq!(w.press(&w.member).await.0, 403);
    // Another workspace's person, and a set nobody offers.
    let other = workspace(&w.su).await;
    let stranger = person(&w.su, other, "owner", &w.http, &w.base).await;
    assert_eq!(w.press(&stranger).await.0, 404);
    let unknown = w
        .call(
            &w.base,
            &w.owner.token,
            "POST",
            "/sticker-sets/dogs/add",
            None,
        )
        .await;
    assert_eq!(unknown.0, 404);
    // An agent's own credential.
    let agent = Uuid::new_v4();
    for sql in [
        "INSERT INTO member(id,workspace_id,kind,display_name,handle) VALUES($1,$2,'agent','a-'||$1,'a-'||$1)",
        "INSERT INTO workspace_membership(workspace_id,member_id,role) VALUES($2,$1,'member')",
    ] {
        sqlx::query(sql).bind(agent).bind(w.ws).execute(&w.su).await.unwrap();
    }
    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        w.ws,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query("INSERT INTO token(workspace_id,kind,actor_member_id,token_hash,scopes,label) VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),ARRAY['messages:write','messages:read'],'sets')")
        .bind(w.ws).bind(agent).bind(&bearer).execute(&w.su).await.unwrap();
    for (method, path) in [("GET", "/sticker-sets"), ("POST", "/sticker-sets/cats/add")] {
        assert_eq!(
            w.call(&w.base, &bearer, method, path, None).await.0,
            403,
            "{method} {path}"
        );
    }
    assert!(w.source.calls().is_empty());
    assert_eq!(w.rows().await, (0, 0, 0));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn one_press_too_many_is_told_when_to_come_back() {
    let limits = StickerLimits {
        per_member: 1,
        ..StickerLimits::default()
    };
    let w = world_with(
        &[1],
        Setting {
            limits,
            ..Setting::default()
        },
    )
    .await;
    w.add().await;
    let at = format!("{}/v1/workspaces/{}/sticker-sets/cats/add", w.base, w.ws);
    let response = w
        .http
        .post(at)
        .bearer_auth(&w.member.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    let wait: u64 = response.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((3000..=3601).contains(&wait), "{wait}");
}

/// The roles are laid down again after the migration, and the tenant role still cannot move a link, take one away or
/// rewrite who added a set.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs DATABASE_URL"]
async fn the_rights_on_the_new_tables_survive_the_roles_being_installed_again() {
    let w = world(&[1]).await;
    w.add().await;
    install_roles();
    for (sql, allowed) in [
        (
            "UPDATE expression_pack SET in_picker=in_picker, changed_at=now()",
            true,
        ),
        ("UPDATE expression_pack SET added_by=added_by", false),
        ("UPDATE expression_pack SET pack_id=pack_id", false),
        ("DELETE FROM expression_pack", false),
        ("UPDATE expression_pack_item SET item_rev=item_rev", false),
        ("DELETE FROM expression_pack_item", false),
    ] {
        let done = momo_db::with_tenant_tx(&w.api, w.ws, move |conn| {
            Box::pin(async move {
                sqlx::query(sql).execute(conn).await?;
                Ok::<_, momo_db::DbError>(())
            })
        })
        .await;
        assert_eq!(done.is_ok(), allowed, "{sql}: {done:?}");
    }
    for role in ["momo_notifier", "momo_relay", "momo_worker"] {
        let pool = role_pool(role).await;
        for table in ["expression_pack", "expression_pack_item"] {
            let read = sqlx::query(&format!("SELECT 1 FROM {table}"))
                .execute(&pool)
                .await;
            assert!(read.is_err(), "{role} reads {table}");
        }
    }
}
