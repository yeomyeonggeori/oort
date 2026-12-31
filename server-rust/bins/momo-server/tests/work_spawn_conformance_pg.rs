//! DB-backed conformance for **#3570** (T5): the owner's signed NEW-work spawn
//! (`POST …/work-spawns`, ADR-0198 D4 · 증보 1 D7, ADR-0146, ADR-0188 D3 · D6),
//! against the real router on an isolated PG as `momo_app` (NOBYPASSRLS).
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `flag_off_refuses_by_name_and_writes_nothing` | open the route without `MOMO_HUMAN_CONTROL_SIGNATURE_REQUIRED` |
//! | `a_signed_spawn_is_one_control_and_never_a_message` | send a message / bump `channel_seq` / emit an outbox row from the route, drop the signature columns, the provenance row or the audit row |
//! | `the_owners_mac_runs_the_session_the_spawn_asked_for` | drop the human arm of `dispatched_spawn_owner_in_tx` or of `spawn_ack_session_matches_in_tx`, or let the ack event carry the prompt |
//! | `no_one_but_the_owner_reaches_the_owners_mac` | drop the `owner_member_id = requester` filter of the host derivation (a teammate with a valid key and a valid statement then spawns on the owner's Mac) |
//! | `an_agent_bearer_spawns_nothing` | add the route to `required_agent_scope` |
//! | `an_offline_or_revoked_mac_is_refused_before_the_nonce_is_spent` | drop the online check (`work_host_online_sql`), or verify the signature before it |
//! | `no_signature_a_stale_one_or_a_spent_nonce_is_refused` | skip `authorize_human_control_in_tx`, drop the replay lookup, or stop spending the nonce |
//! | `the_prompt_is_bound_by_the_signature` / `…_the_folder_…` / `…_the_harness_…` / `…_the_room_the_thread_and_the_message_…` / `…_the_agent_…` | drop that line of the v4 body (`momo-wire`), or rebuild the statement from something other than the request |
//! | `a_personal_agent_is_the_owners_own_and_matches_the_harness` | drop the `owner_human_id`, `owner_only`, live-member or harness check |
//! | `each_harness_launches_exactly_its_own_tool` (#7213) | let a non-Claude harness launch any tool that is not Claude (the old `codex => !claude`), or drop the `tool_key` comparison of `personal_agent_ok_in_tx` |
//! | `a_new_workspace_seeds_grok_and_antigravity_off_and_refuses_them` (#7213) | seed `grok` or `antigravity` switched on in migration 241's `momo_seed_work_tool_profiles` |
//! | `grok_build_and_antigravity_turn_on_as_personal_agents` (#7213) | drop `grok_build` / `antigravity` from `SubscriptionHarness::parse` or from the migration's harness check |
//! | `the_thread_and_message_must_be_the_owners_own_in_this_room` | drop the author / channel / thread checks |
//! | `a_personal_agent_is_turned_on_by_its_owner_and_only_the_owner_can_call_it` (#3591) | drop the `owner_human_id` / `owner_only` mark of `mark_personal_agent_in_tx`, or the owner filter of `personal_agent_ok_in_tx` |
//! | `an_alias_is_unique_and_nobody_touches_another_persons_personal_agent` (#3591) | drop the `owner_human_id` predicate of `find_owned_personal_agent_in_tx` / `mark_personal_agent_in_tx`, the `DuplicateHandle` arm, `require_human` or the one-per-harness lookup |
//! | `a_switched_off_personal_agent_cannot_be_called_and_keeps_its_history` (#3591) | drop `status = 'suspended'` from the off switch, or the `personal_disabled_at` guard of turning back on |
//! | `the_roster_reads_a_personal_agent_per_viewer` (#3591) | drop the owner comparison in roster visibility |
//! | `conversion_is_for_owner_only_agents_with_nothing_attached` (#3591 M1) | drop the `owner_only` / attached-connection checks of `mark_personal_agent_in_tx` |
//! | `a_deleted_personal_agent_does_not_block_turning_on_again` (#3591 M2) | drop the delete branch of `personal_agent_member_guard` (migration 123) |
//! | `a_full_pool_is_refused_before_the_nonce_is_spent` | drop `acquire_slot_in_tx` |
//! | `a_room_that_takes_nothing_new_starts_no_work` (#8175) | leave `takes_something_new_in_tx` out of `spawn_in_tx`, or ask it after the signature |
//! | `shell_and_unregistered_tools_are_refused` | drop `remote_host_refuses_tool_in_tx` or `work_tool_is_enabled_in_tx` |
//! | `a_call_leaves_the_ledger_with_its_message` (#8175) | leave `payload` alone when the message a call was made from is deleted, or when the host settles a call whose message is gone; or change the words of a call the host still has to check |
//! | `a_call_that_was_deleted_earlier_leaves_the_ledger_too` (#8175) | leave the ledger out of `message_delete_backfill`, or count or change a call the host still has to check |
//! | `a_call_whose_message_is_gone_starts_nothing` (#8175) | open the session although the message behind its control is deleted, or write the refusal line for such a call |
//! | `a_work_that_goes_on_ends_without_the_name_its_deleted_message_gave_it` (#8175) | keep the name in `end_work_session_in_tx`, or hand the caller the row with the old one |
//! | `a_work_that_is_over_loses_its_name_with_its_message_and_is_not_taken_up` (#8175) | leave the name out of the delete, count an orphaned session as going on, or let one be resumed whose message is deleted |
//! | `a_work_that_was_taken_up_loses_its_name_when_the_last_session_ends` (#8175) | rename the card while its last session goes on, or only the session that ended, or leave out what asked for the resume, at the end or in `settle_control_ack_in_tx` |
//! | `a_delete_and_a_host_that_meet_do_not_leave_the_name_to_each_other` (#8175) | ask whether the message is deleted in the statement that waits for the row, or lock no sessions when a message is deleted |
//! | `a_work_whose_message_was_deleted_earlier_loses_its_name_too` (#8175) | leave the names out of `message_delete_backfill`, or count or change a work that goes on |
//! | `a_tool_off_the_macs_list_and_a_tool_that_would_not_start_each_say_so` (#6743) | drop the `tool_not_allowlisted` or `agent_start_failed` arm of `SpawnRefusalReason::from_host_label`, or match a label by prefix or case; the re-ack check pins that a settled control is not acknowledged again |
//!
//! `#[ignore]` — needs a real Postgres plus the runtime roles:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:26775/momo \
//!   cargo test -p momo-server --test work_spawn_conformance_pg \
//!   -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use common::{login, serve_state, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_messaging::{create_channel, ChannelKind, NewChannel};
use momo_server::config::DeviceKeySettings;
use momo_server::message_delete_backfill::{backfill_once, Backfill};
use momo_server::{AppState, RealtimeAdvert};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use momo_wire::human_control::{
    ControlContent, ControlSchema, DeviceEndorse, DeviceKeyAlg, HumanControl,
};
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const INSTANCE_ID: &str = "inst_3570_conformance";
const HOST_SEED: u8 = 73;

// ---------------------------------------------------------------------------
// harness (same shape as device_key_conformance_pg.rs)
// ---------------------------------------------------------------------------

fn settings(required: bool) -> DeviceKeySettings {
    DeviceKeySettings {
        instance_id: Some(INSTANCE_ID.to_string()),
        host_register_signature_required: false,
        refresh_reuse_sweep_all_sessions: false,
        human_control_signature_required: required,
        ..DeviceKeySettings::default()
    }
}

async fn start_server(settings: DeviceKeySettings) -> String {
    serve_state(
        AppState::new(
            momo_app_pool().await,
            TEST_JWT_SECRET.to_string(),
            RealtimeAdvert::SameOrigin,
        )
        .with_device_keys(settings),
    )
    .await
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

fn code(body: &Value) -> Option<&str> {
    body["error"]["code"].as_str().or(body["code"].as_str())
}

/// A software stand-in for a device's Secure Enclave key.
struct DeviceKeyPair {
    signing: SigningKey,
    public_b64: String,
}

impl DeviceKeyPair {
    fn new(label: &str) -> DeviceKeyPair {
        let seed = Sha256::digest(format!("#3023 {label} {}", Uuid::new_v4()).as_bytes());
        let signing = SigningKey::from_slice(&seed).expect("a SHA-256 is a valid scalar here");
        let point = signing.verifying_key().to_sec1_point(true);
        DeviceKeyPair {
            public_b64: BASE64.encode(point.as_bytes()),
            signing,
        }
    }

    fn sign(&self, bytes: &[u8]) -> String {
        let signature: Signature = self.signing.sign(bytes);
        BASE64.encode(signature.to_bytes())
    }
}

fn ed25519_host_key(seed: u8) -> String {
    let key = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    BASE64.encode(key.verifying_key().to_bytes())
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

struct Stage {
    su: PgPool,
    http: reqwest::Client,
    base: String,
    workspace: Uuid,
    person: Uuid,
    access: String,
    other_access: String,
    teammate: Uuid,
    channel: Uuid,
    /// The ids the owner's Mac announced (opaque; there is no path anywhere).
    project: String,
    question: String,
    host: Uuid,
    root: DeviceKeyPair,
    root_id: Uuid,
    phone: DeviceKeyPair,
    phone_id: Uuid,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("hc-{}", &id.simple().to_string()[..10]);
    let email = format!("{id}@human-control.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(&handle)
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
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    (id, email)
}

/// A phone QR-linked (ADR-0180) from the sign-in `desktop_access` — since #3119
/// the only kind of sign-in a phone key registers on. Its access token.
async fn link_phone(http: &reqwest::Client, base: &str, desktop_access: &str) -> String {
    let host = base.trim_start_matches("http://");
    let issued = http
        .post(format!("{base}/v1/auth/device-link"))
        .bearer_auth(desktop_access)
        .header("host", host)
        .header("x-forwarded-proto", "http")
        .send()
        .await
        .expect("issue device link");
    assert_eq!(issued.status().as_u16(), 201, "issue device link");
    let voucher = issued.json::<Value>().await.expect("link body")["token"]
        .as_str()
        .expect("token")
        .to_string();
    let redeemed = http
        .post(format!("{base}/v1/auth/device-link/redeem"))
        .header("host", host)
        .header("x-forwarded-proto", "http")
        .json(&json!({ "token": voucher, "device": { "name": "폰", "platform": "ios" } }))
        .send()
        .await
        .expect("redeem device link");
    assert_eq!(redeemed.status().as_u16(), 200, "redeem device link");
    let body: Value = redeemed.json().await.expect("redeem body");
    body["accessToken"].as_str().expect("access").to_string()
}

impl Stage {
    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        bearer: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(bearer);
        let request = match body {
            Some(body) => request.json(&body),
            None => request,
        };
        let response = request.send().await.expect("request");
        let status = response.status().as_u16();
        let text = response.text().await.expect("body");
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn post(&self, path: &str, bearer: &str, body: Value) -> (u16, Value) {
        self.call(reqwest::Method::POST, path, bearer, Some(body))
            .await
    }

    fn keys_path(&self) -> String {
        format!("/v1/workspaces/{}/device-keys", self.workspace)
    }

    /// A host-signed request exactly as workd sends it (v2).
    async fn host_request(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let raw = body
            .as_ref()
            .map(|body| serde_json::to_vec(body).expect("json"))
            .unwrap_or_default();
        let sent_at_ms = now_ms();
        let request_id = Uuid::new_v4();
        let payload = momo_wire::signing::request_payload(
            method,
            path,
            self.workspace,
            self.host,
            sent_at_ms,
            &momo_wire::signing::sha256_hex(&raw),
            request_id,
        );
        let signature = momo_wire::signing::sign_base64(&[HOST_SEED; 32], &payload).expect("sign");
        let mut request = self
            .http
            .request(
                reqwest::Method::from_bytes(method.as_bytes()).unwrap(),
                format!("{}{path}", self.base),
            )
            .header("Authorization", format!("MomoHost {}", self.host))
            .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
            .header("X-Momo-Work-Host-Signature", signature)
            .header("X-Momo-Work-Host-Request-ID", request_id.to_string());
        if body.is_some() {
            request = request.header("content-type", "application/json").body(raw);
        }
        let response = request.send().await.expect("host request");
        let status = response.status().as_u16();
        let text = response.text().await.expect("body");
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn poll(&self) -> Value {
        let (status, body) = self
            .host_request(
                "GET",
                &format!(
                    "/v1/workspaces/{}/work-hosts/{}/pending-controls",
                    self.workspace, self.host
                ),
                None,
            )
            .await;
        assert_eq!(status, 200, "the host polls its own queue: {body}");
        body
    }
}

async fn stage(required: bool) -> Stage {
    stage_with(settings(required)).await
}

async fn stage_with(config: DeviceKeySettings) -> Stage {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("hc-{workspace}"))
        .execute(&su)
        .await
        .expect("seed workspace");
    let (person, person_email) = seed_human(&su, workspace, "member").await;
    let (teammate, other_email) = seed_human(&su, workspace, "member").await;
    let channel = create_channel(
        &app,
        workspace,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("hc-{}", &Uuid::new_v4().simple().to_string()[..8]),
            topic: None,
            created_by: person,
        },
    )
    .await
    .expect("create channel")
    .id;
    sqlx::query(
        "INSERT INTO work_tool_profile \
           (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
         VALUES ($1, 'claude', 'claude', $2, true, $3, $3) \
         ON CONFLICT (workspace_id, tool_key) DO UPDATE SET enabled = true",
    )
    .bind(workspace)
    .bind(json!({"command": "never-run", "arguments": []}))
    .bind(person)
    .execute(&su)
    .await
    .expect("seed work tool profile");
    for (key, command) in [("codex", "never-run"), ("shell", "sh")] {
        sqlx::query(
            "INSERT INTO work_tool_profile \
               (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
             VALUES ($1, $2, $2, $3, true, $4, $4) \
             ON CONFLICT (workspace_id, tool_key) DO UPDATE SET enabled = true, launch_template = $3",
        )
        .bind(workspace)
        .bind(key)
        .bind(json!({"command": command, "arguments": []}))
        .bind(person)
        .execute(&su)
        .await
        .expect("seed extra work tool profile");
    }

    let base = start_server(config).await;
    let http = reqwest::Client::new();
    let access = login(&http, &base, workspace, &person_email).await;
    let other_access = login(&http, &base, workspace, &other_email).await;
    let mut stage = Stage {
        su,
        http,
        base,
        workspace,
        person,
        access,
        other_access,
        teammate,
        channel,
        project: format!("fld_{}", &Uuid::new_v4().simple().to_string()[..20]),
        question: format!("fld_{}", &Uuid::new_v4().simple().to_string()[..20]),
        host: Uuid::nil(),
        root: DeviceKeyPair::new("mac"),
        root_id: Uuid::nil(),
        phone: DeviceKeyPair::new("phone"),
        phone_id: Uuid::nil(),
    };

    // The member host (unsigned registration: the host_register flag is off).
    let (status, body) = stage
        .post(
            &format!("/v1/workspaces/{workspace}/work-hosts"),
            &stage.access,
            json!({ "scope": "member", "type": "workd", "displayName": "맥",
                    "publicKey": ed25519_host_key(HOST_SEED) }),
        )
        .await;
    assert_eq!(status, 201, "register the member host: {body}");
    stage.host = Uuid::parse_str(body["workHost"]["id"].as_str().unwrap()).unwrap();
    stage
        .announce(stage.host, &stage.project, &stage.question)
        .await;

    // Root (macos, password) and an endorsed phone.
    let (status, body) = stage
        .post(
            &stage.keys_path(),
            &stage.access,
            json!({ "alg": "p256", "publicKey": stage.root.public_b64, "platform": "macos",
                    "label": "맥", "currentPassword": TEST_PASSWORD }),
        )
        .await;
    assert_eq!(status, 201, "register root: {body}");
    stage.root_id = Uuid::parse_str(body["deviceKey"]["id"].as_str().unwrap()).unwrap();
    let phone_access = link_phone(&stage.http, &stage.base, &stage.access).await;
    let (status, body) = stage
        .post(
            &stage.keys_path(),
            &phone_access,
            json!({ "alg": "p256", "publicKey": stage.phone.public_b64, "platform": "ios",
                    "label": "폰" }),
        )
        .await;
    assert_eq!(status, 201, "register phone: {body}");
    stage.phone_id = Uuid::parse_str(body["deviceKey"]["id"].as_str().unwrap()).unwrap();
    let letter = stage.root.sign(
        &DeviceEndorse {
            workspace_id: workspace,
            member_id: person,
            root_key_id: stage.root_id,
            target_alg: DeviceKeyAlg::P256,
            target_public_key_b64: &stage.phone.public_b64,
            label: "폰",
        }
        .signed_bytes()
        .expect("endorse bytes"),
    );
    let (status, body) = stage
        .post(
            &format!("{}/{}/endorsement", stage.keys_path(), stage.phone_id),
            &stage.access,
            json!({ "rootKeyId": stage.root_id, "signature": letter }),
        )
        .await;
    assert_eq!(status, 200, "endorse phone: {body}");
    stage
}

// ---------------------------------------------------------------------------
// #3570 helpers
// ---------------------------------------------------------------------------

/// What the owner's client asks for, and therefore what it signs.
#[derive(Clone)]
struct Req {
    tool: &'static str,
    label: &'static str,
    prompt: String,
    channel: Uuid,
    thread: Option<Uuid>,
    origin: Option<Uuid>,
    agent: Option<Uuid>,
    folder: String,
    hint: Option<Uuid>,
}

/// The signature columns of one stored spawn.
type StoredSpawn = (
    Option<Uuid>,
    Option<String>,
    Option<Uuid>,
    Option<Uuid>,
    Option<Uuid>,
    Option<Uuid>,
);

/// A person's key as the client holds it.
struct Signer<'a> {
    key: &'a DeviceKeyPair,
    key_id: Uuid,
    member: Uuid,
}

impl Stage {
    /// What the owner asks for by default: a question to their own tool, in the
    /// 질문용 폴더, from the room's main line, no agent.
    fn req(&self) -> Req {
        Req {
            tool: "claude",
            label: "빌드가 왜 깨지는지",
            prompt: "이 저장소의 빌드가 왜 깨지는지 봐 줘".to_string(),
            channel: self.channel,
            thread: None,
            origin: None,
            agent: None,
            folder: self.question.clone(),
            hint: None,
        }
    }

    fn phone_signer(&self) -> Signer<'_> {
        Signer {
            key: &self.phone,
            key_id: self.phone_id,
            member: self.person,
        }
    }

    fn mac_signer(&self) -> Signer<'_> {
        Signer {
            key: &self.root,
            key_id: self.root_id,
            member: self.person,
        }
    }

    /// The host announced its folders (as its signed heartbeat would): opaque
    /// ids and names, never a path.
    async fn announce(&self, host: Uuid, project: &str, question: &str) {
        for (id, name, kind) in [
            (project, "momo", "project"),
            (question, "질문용 폴더", "question"),
        ] {
            sqlx::query(
                "INSERT INTO work_host_folder (workspace_id, host_id, folder_id, display_name, kind) \
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(self.workspace)
            .bind(host)
            .bind(id)
            .bind(name)
            .bind(kind)
            .execute(&self.su)
            .await
            .expect("announce a folder");
        }
    }

    fn spawns_path(&self) -> String {
        format!("/v1/workspaces/{}/work-spawns", self.workspace)
    }

    /// A statement for `host`, signed by `signer`, over exactly `req`.
    fn sign_for(
        &self,
        signer: &Signer<'_>,
        host: Uuid,
        req: &Req,
        nonce: Uuid,
        issued: i64,
        expires: i64,
    ) -> Value {
        let bytes = HumanControl {
            instance_id: INSTANCE_ID,
            workspace_id: self.workspace,
            member_id: signer.member,
            device_key_id: signer.key_id,
            host_id: host,
            session_id: None,
            nonce,
            issued_at_ms: issued,
            expires_at_ms: expires,
            content: ControlContent::SpawnTask {
                agent_member_id: req.agent,
                folder_id: &req.folder,
                tool: req.tool,
                channel_id: req.channel,
                thread_root_id: req.thread,
                origin_message_id: req.origin,
                label: req.label,
                prompt: &req.prompt,
            },
        }
        .signed_bytes_as(ControlSchema::V4)
        .expect("v4 spawn bytes");
        let mut signature = json!({
            "deviceKeyId": signer.key_id, "nonce": nonce, "issuedAtMs": issued,
            "expiresAtMs": expires, "signature": signer.key.sign(&bytes),
            "folderId": req.folder,
        });
        if let Some(agent) = req.agent {
            signature["agentMemberId"] = json!(agent);
        }
        signature
    }

    fn body(req: &Req, signature: Value) -> Value {
        json!({
            "tool": req.tool, "label": req.label, "prompt": req.prompt,
            "channelId": req.channel, "threadRootId": req.thread,
            "originMessageId": req.origin, "targetHostId": req.hint,
            "humanSignature": signature,
        })
    }

    /// The owner's phone signs `req` for the owner's Mac and sends it.
    async fn spawn(&self, req: &Req) -> (u16, Value, Uuid) {
        self.spawn_as(&self.phone_signer(), &self.access, self.host, req)
            .await
    }

    async fn spawn_as(
        &self,
        signer: &Signer<'_>,
        bearer: &str,
        host: Uuid,
        req: &Req,
    ) -> (u16, Value, Uuid) {
        let nonce = Uuid::new_v4();
        let issued = now_ms();
        let signature = self.sign_for(signer, host, req, nonce, issued, issued + 5 * 60_000);
        let (status, body) = self
            .post(&self.spawns_path(), bearer, Self::body(req, signature))
            .await;
        (status, body, nonce)
    }

    /// The heartbeat's own column, stamped (the host is online for 90 s).
    async fn host_online(&self, host: Uuid, online: bool) {
        sqlx::query(
            "UPDATE work_host SET last_seen_at = CASE WHEN $2 THEN clock_timestamp() \
                                               ELSE clock_timestamp() - interval '1 hour' END \
              WHERE id = $1",
        )
        .bind(host)
        .bind(online)
        .execute(&self.su)
        .await
        .expect("stamp last_seen_at");
    }

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.workspace)
            .fetch_one(&self.su)
            .await
            .expect(sql)
    }

    async fn spawn_controls(&self) -> i64 {
        self.count("SELECT count(*) FROM work_control WHERE workspace_id = $1 AND kind = 'spawn'")
            .await
    }

    async fn spent_nonces(&self) -> i64 {
        self.count("SELECT count(*) FROM human_control_nonce WHERE workspace_id = $1")
            .await
    }

    /// Everything the message path would have written.
    async fn message_path(&self) -> (i64, i64, i64) {
        (
            self.count(
                "SELECT COALESCE(sum(last_seq), 0)::bigint FROM channel_seq cs \
                   JOIN channel c ON c.id = cs.channel_id WHERE c.workspace_id = $1",
            )
            .await,
            self.count("SELECT count(*) FROM message WHERE workspace_id = $1")
                .await,
            self.count("SELECT count(*) FROM outbox WHERE workspace_id = $1")
                .await,
        )
    }

    /// A teammate who has their own Mac, folders and a root key — everything a
    /// real attacker among the team could have.
    async fn teammate_world(&self) -> TeammateWorld {
        let key = DeviceKeyPair::new("teammate-mac");
        let (status, body) = self
            .post(
                &self.keys_path(),
                &self.other_access,
                json!({ "alg": "p256", "publicKey": key.public_b64, "platform": "macos",
                        "label": "동료 맥", "currentPassword": TEST_PASSWORD }),
            )
            .await;
        assert_eq!(status, 201, "the teammate registers a root key: {body}");
        let key_id = Uuid::parse_str(body["deviceKey"]["id"].as_str().unwrap()).unwrap();
        let (status, body) = self
            .post(
                &format!("/v1/workspaces/{}/work-hosts", self.workspace),
                &self.other_access,
                json!({ "scope": "member", "type": "workd", "displayName": "동료 맥",
                        "publicKey": ed25519_host_key(HOST_SEED + 1) }),
            )
            .await;
        assert_eq!(status, 201, "the teammate registers a Mac: {body}");
        let host = Uuid::parse_str(body["workHost"]["id"].as_str().unwrap()).unwrap();
        let project = format!("fld_{}", &Uuid::new_v4().simple().to_string()[..20]);
        let question = format!("fld_{}", &Uuid::new_v4().simple().to_string()[..20]);
        self.announce(host, &project, &question).await;
        self.host_online(host, true).await;
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3) \
             ON CONFLICT DO NOTHING",
        )
        .bind(self.workspace)
        .bind(self.channel)
        .bind(self.teammate)
        .execute(&self.su)
        .await
        .expect("the teammate is in the room");
        TeammateWorld {
            key,
            key_id,
            host,
            project,
            question,
        }
    }

    /// An agent member. `owner_only` gives it a harness and an owner (the one
    /// transition migration 089 allows).
    async fn agent(&self, owner: Uuid, harness: Option<&str>) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'agent', 'Claude', $3)",
        )
        .bind(id)
        .bind(self.workspace)
        .bind(format!("owner-claude-{}", id.simple()))
        .execute(&self.su)
        .await
        .expect("agent member");
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id) \
             VALUES ($1, $2, 'personal', 'https://personal.invalid/disabled', $3)",
        )
        .bind(id)
        .bind(self.workspace)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("agent row");
        if let Some(harness) = harness {
            sqlx::query(
                "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = $3, \
                                  classification = 'personal', classification_status = 'classified', \
                                  classification_source = 'legacy_personal_alias', \
                                  classified_at = now() \
                  WHERE workspace_id = $1 AND member_id = $2",
            )
            .bind(self.workspace)
            .bind(id)
            .bind(harness)
            .execute(&self.su)
            .await
            .expect("owner_only agent");
        }
        id
    }

    /// A message the person posted, as the room sees it.
    async fn say(&self, bearer: &str, channel: Uuid, root: Option<Uuid>, text: &str) -> Uuid {
        let (status, body) = self
            .post(
                &format!(
                    "/v1/workspaces/{}/channels/{channel}/messages",
                    self.workspace
                ),
                bearer,
                json!({ "clientMsgId": Uuid::new_v4(), "body": text, "rootId": root }),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        let id = body["message"]["id"]
            .as_str()
            .or(body["id"].as_str())
            .unwrap_or_else(|| panic!("message id in {body}"));
        Uuid::parse_str(id).unwrap()
    }
}

struct TeammateWorld {
    key: DeviceKeyPair,
    key_id: Uuid,
    host: Uuid,
    project: String,
    question: String,
}

// ---------------------------------------------------------------------------
// the route
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn flag_off_refuses_by_name_and_writes_nothing() {
    let _lock = test_lock().await;
    let s = stage(false).await;
    s.host_online(s.host, true).await;
    let (status, body, _) = s.spawn(&s.req()).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("signed_spawn_disabled"));
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_signed_spawn_is_one_control_and_never_a_message() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    // A message the owner already wrote, to call from.
    let origin = s
        .say(&s.access, s.channel, None, "@owner-claude 빌드 봐 줘")
        .await;
    let before = s.message_path().await;

    let mut req = s.req();
    req.origin = Some(origin);
    req.agent = Some(s.agent(s.person, Some("claude_code")).await);
    let (status, body, nonce) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["replayed"], false);
    let control = &body["workControl"];
    assert_eq!(control["kind"], "spawn");
    assert_eq!(control["status"], "dispatched");
    assert_eq!(control["targetHostId"], json!(s.host.to_string()));
    assert_eq!(control["requesterMemberId"], json!(s.person.to_string()));
    assert_eq!(control["payload"]["prompt"], json!(req.prompt));
    assert_eq!(control["payload"]["tool"], "claude");
    assert!(control.get("sessionId").is_none(), "no session exists yet");
    let control_id = Uuid::parse_str(control["id"].as_str().unwrap()).unwrap();

    // The message path is untouched: no `channel_seq` bump, no message, no
    // outbox row — a spawn is a work-control, not a chat message.
    assert_eq!(
        s.message_path().await,
        before,
        "channel_seq · message · outbox unchanged"
    );

    // The signature columns, the spent nonce, the provenance and audit rows.
    let (agent, folder, thread, origin_col, key, human_nonce): StoredSpawn = sqlx::query_as(
        "SELECT human_spawn_agent_member_id, human_spawn_folder_id, human_spawn_thread_root_id, \
                human_spawn_origin_message_id, device_key_id, human_nonce \
           FROM work_control WHERE id = $1",
    )
    .bind(control_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(agent, req.agent);
    assert_eq!(folder.as_deref(), Some(s.question.as_str()));
    assert_eq!((thread, origin_col), (None, Some(origin)));
    assert_eq!((key, human_nonce), (Some(s.phone_id), Some(nonce)));
    assert_eq!(s.spent_nonces().await, 1);
    let provenance: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM action_signature \
          WHERE workspace_id = $1 AND entity_type = 'work_control' AND entity_id = $2 AND alg = 'p256'",
    )
    .bind(s.workspace)
    .bind(control_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(provenance, 1);
    let audit: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = 'work.spawn.requested' \
            AND target_id = $2",
    )
    .bind(s.workspace)
    .bind(control_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert!(
        !audit.to_string().contains(&req.prompt),
        "the audit row says what was asked, never the prompt: {audit}"
    );

    // The host's poll carries the envelope workd verifies — folder and agent,
    // and the whole prompt for the host alone.
    let poll = s.poll().await;
    let relayed = poll["workControls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == json!(control_id.to_string()))
        .cloned()
        .expect("the spawn is dispatched to the host");
    assert_eq!(relayed["payload"]["prompt"], json!(req.prompt));
    assert_eq!(relayed["humanSignature"]["folderId"], json!(s.question));
    assert_eq!(
        relayed["humanSignature"]["agentMemberId"],
        json!(req.agent.unwrap().to_string())
    );
    assert_eq!(
        relayed["humanSignature"]["originMessageId"],
        json!(origin.to_string())
    );
    assert!(relayed["humanSignature"].get("threadRootId").is_none());

    // A harness spawn (「내 도구」) names no agent: nothing about one is stored.
    let mut tool = s.req();
    tool.folder = s.project.clone();
    let (status, body, _) = s.spawn(&tool).await;
    assert_eq!(status, 201, "{body}");
    let stored: Option<Uuid> =
        sqlx::query_scalar("SELECT human_spawn_agent_member_id FROM work_control WHERE id = $1")
            .bind(Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap())
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!(stored, None, "a harness spawn has no agent member");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_owners_mac_runs_the_session_the_spawn_asked_for() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let req = s.req();
    // The desktop (the root key itself) signs this one.
    let (status, body, _) = s.spawn_as(&s.mac_signer(), &s.access, s.host, &req).await;
    assert_eq!(status, 201, "{body}");
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();

    // The host creates the session the control describes — same channel, host,
    // tool and label — and the OWNER (the human requester) owns it.
    let (status, created) = s
        .host_request(
            "POST",
            &format!("/v1/workspaces/{}/work-sessions", s.workspace),
            Some(
                json!({ "channelId": s.channel, "hostId": s.host, "tool": req.tool,
                         "label": req.label, "controlId": control }),
            ),
        )
        .await;
    assert_eq!(status, 201, "the host opens the session: {created}");
    let session = Uuid::parse_str(created["workSession"]["id"].as_str().unwrap()).unwrap();
    let owner: Uuid = sqlx::query_scalar("SELECT member_id FROM work_session WHERE id = $1")
        .bind(session)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(owner, s.person);

    // A control that does not describe it is not dispatchable (another label).
    let (status, _) = s
        .host_request(
            "POST",
            &format!("/v1/workspaces/{}/work-sessions", s.workspace),
            Some(
                json!({ "channelId": s.channel, "hostId": s.host, "tool": req.tool,
                         "label": "다른 제목", "controlId": control }),
            ),
        )
        .await;
    assert_eq!(status, 409);

    // The ack binds that session and settles the control.
    let (status, acked) = s
        .host_request(
            "POST",
            &format!("/v1/workspaces/{}/work-controls/{control}/ack", s.workspace),
            Some(json!({ "ok": true, "sessionId": session })),
        )
        .await;
    assert_eq!(status, 200, "{acked}");
    assert_eq!(acked["workControl"]["status"], "acked");

    // The room hears that a task started — never the owner's whole prompt.
    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload::text LIKE '%' || $2 || '%'",
    )
    .bind(s.workspace)
    .bind(&req.prompt)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(leaked, 0, "no outbox event carries the prompt");
    let acked_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 \
            AND payload::text LIKE '%work.control.acked%'",
    )
    .bind(s.workspace)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert!(
        acked_events >= 1,
        "the ack is announced (without the prompt)"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn no_one_but_the_owner_reaches_the_owners_mac() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let t = s.teammate_world().await;
    let teammate = Signer {
        key: &t.key,
        key_id: t.key_id,
        member: s.teammate,
    };

    // 1. The teammate holds a valid key and signs a perfectly valid statement
    // for the OWNER'S Mac and the OWNER'S folder: no host of theirs issued that
    // folder, so there is no path to the owner's Mac.
    let mut onto_owner = s.req();
    onto_owner.folder = s.question.clone();
    let (status, body, _) = s
        .spawn_as(&teammate, &s.other_access, s.host, &onto_owner)
        .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(code(&body), Some("spawn_folder_not_found"));

    // 2. … naming the owner's host as a hint does not help: the hint only
    // narrows the teammate's OWN hosts.
    let mut hinted = s.req();
    hinted.folder = t.question.clone();
    hinted.hint = Some(s.host);
    let (status, body, _) = s
        .spawn_as(&teammate, &s.other_access, s.host, &hinted)
        .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(code(&body), Some("spawn_host_not_found"));

    // 3. The owner cannot be sent to the teammate's Mac either: the teammate's
    // folder id is nothing on the owner's hosts.
    let mut onto_teammate = s.req();
    onto_teammate.folder = t.question.clone();
    let (status, body, _) = s.spawn(&onto_teammate).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(code(&body), Some("spawn_folder_not_found"));
    let mut hinted_owner = s.req();
    hinted_owner.folder = t.project.clone();
    hinted_owner.hint = Some(t.host);
    let (status, body, _) = s.spawn(&hinted_owner).await;
    assert_eq!(status, 404, "{body}");

    // 4. A workspace-scoped host (a team machine) is no one's personal Mac.
    let (status, body) = s
        .post(
            &format!("/v1/workspaces/{}/work-hosts", s.workspace),
            &s.access,
            json!({ "scope": "workspace", "type": "workd", "displayName": "팀 서버",
                    "publicKey": ed25519_host_key(HOST_SEED + 2) }),
        )
        .await;
    // A member may not register one; an admin would. Either way it is no target.
    if status == 201 {
        let team = Uuid::parse_str(body["workHost"]["id"].as_str().unwrap()).unwrap();
        let team_folder = format!("fld_{}", &Uuid::new_v4().simple().to_string()[..20]);
        s.announce(team, &team_folder, &format!("{team_folder}q"))
            .await;
        s.host_online(team, true).await;
        let mut onto_team = s.req();
        onto_team.folder = team_folder;
        let (status, body, _) = s.spawn(&onto_team).await;
        assert_eq!(status, 404, "{body}");
    }

    assert_eq!(s.spawn_controls().await, 0, "no control reached any Mac");
    assert_eq!(s.spent_nonces().await, 0, "and no nonce was spent");
    // The owner's own spawn still works, and lands on the owner's Mac.
    let (status, body, _) = s.spawn(&s.req()).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(
        body["workControl"]["targetHostId"],
        json!(s.host.to_string())
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_agent_bearer_spawns_nothing() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let agent = s.agent(s.person, None).await;
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{}.{secret}", s.workspace);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['work:control','messages:write'], 't5-conformance')",
    )
    .bind(s.workspace)
    .bind(agent)
    .bind(&token)
    .execute(&s.su)
    .await
    .expect("seed agent bearer");

    // Even carrying the owner's valid statement, an agent bearer is not a person.
    let (status, body, _) = s
        .spawn_as(&s.phone_signer(), &token, s.host, &s.req())
        .await;
    assert!(
        status == 403 || status == 401,
        "an agent bearer is refused: {status} {body}"
    );
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
    // The agent's own door still opens only for kill (ADR-0188 D3): a spawn
    // control addressed to the owner's Mac by an agent is refused as before.
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_offline_or_revoked_mac_is_refused_before_the_nonce_is_spent() {
    let _lock = test_lock().await;
    let s = stage(true).await;

    // Offline: the Mac has not heartbeated within the window.
    s.host_online(s.host, false).await;
    let req = s.req();
    let nonce = Uuid::new_v4();
    let issued = now_ms();
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        nonce,
        issued,
        issued + 300_000,
    );
    let (status, body) = s
        .post(
            &s.spawns_path(),
            &s.access,
            Stage::body(&req, signature.clone()),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("work_host_offline"));
    assert_eq!((s.spawn_controls().await, s.spent_nonces().await), (0, 0));

    // The same signed statement goes through once the Mac is back: the refusal
    // did not spend it.
    s.host_online(s.host, true).await;
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&req, signature))
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(s.spawn_controls().await, 1);

    // Revoked: the host (and its folders) are gone; the owner is told so.
    let (status, body) = s
        .call(
            reqwest::Method::DELETE,
            &format!("/v1/workspaces/{}/work-hosts/{}", s.workspace, s.host),
            &s.access,
            None,
        )
        .await;
    assert!(status == 200 || status == 204, "revoke: {status} {body}");
    let (status, body, _) = s.spawn(&s.req()).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(code(&body), Some("spawn_host_not_found"));
    assert_eq!(s.spawn_controls().await, 1, "the revoked Mac took nothing");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn no_signature_a_stale_one_or_a_spent_nonce_is_refused() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let req = s.req();

    // No signature at all.
    let (status, body) = s
        .post(
            &s.spawns_path(),
            &s.access,
            json!({ "tool": req.tool, "label": req.label, "prompt": req.prompt,
                    "channelId": req.channel }),
        )
        .await;
    assert!(status == 400 || status == 422, "{status} {body}");
    // A signature of the wrong bytes.
    let nonce = Uuid::new_v4();
    let issued = now_ms();
    let mut forged = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        nonce,
        issued,
        issued + 300_000,
    );
    forged["signature"] = json!(s.phone.sign(b"not the statement"));
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&req, forged))
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("device_signature_invalid"));
    // A statement that expired an hour ago.
    let old = now_ms() - 3_600_000;
    let stale = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        Uuid::new_v4(),
        old,
        old + 300_000,
    );
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&req, stale))
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("device_signature_expired"));
    assert_eq!((s.spawn_controls().await, s.spent_nonces().await), (0, 0));

    // The first use is accepted and spends the nonce; the very same request
    // again is a retry (200, the same control), not a second spawn.
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        nonce,
        issued,
        issued + 300_000,
    );
    let (status, first) = s
        .post(
            &s.spawns_path(),
            &s.access,
            Stage::body(&req, signature.clone()),
        )
        .await;
    assert_eq!(status, 201, "{first}");
    let (status, again) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&req, signature))
        .await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(again["replayed"], true);
    assert_eq!(again["workControl"]["id"], first["workControl"]["id"]);
    assert_eq!(s.spawn_controls().await, 1);

    // The nonce on a DIFFERENT spawn is a replay, never a second control.
    let mut other = s.req();
    other.prompt = "이번엔 다른 일을 시켜 줘".to_string();
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        &other,
        nonce,
        issued,
        issued + 300_000,
    );
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&other, signature))
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("spawn_nonce_reused"));
    assert_eq!(s.spawn_controls().await, 1);
    assert_eq!(s.spent_nonces().await, 1);

    // A nonce spent by a statement that left no control behind (a host
    // registration, say) is spent all the same: the barrier is the nonce table,
    // not the ledger.
    let taken = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO human_control_nonce (workspace_id, nonce, device_key_id, kind, expires_at) \
         VALUES ($1, $2, $3, 'host_register', now() + interval '10 minutes')",
    )
    .bind(s.workspace)
    .bind(taken)
    .bind(s.phone_id)
    .execute(&s.su)
    .await
    .expect("spend a nonce elsewhere");
    let req = s.req();
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        taken,
        issued,
        issued + 300_000,
    );
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(&req, signature))
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("device_nonce_replayed"));
    assert_eq!(s.spawn_controls().await, 1);
}

// ---- every signed field is bound -------------------------------------------

/// Sign `signed`, send `sent`: the server rebuilds the statement from what it
/// is asked to write, so any difference is a signature that does not verify —
/// and it spends nothing and writes nothing.
async fn assert_tamper_refused(s: &Stage, signed: &Req, sent: &Req) {
    let nonce = Uuid::new_v4();
    let issued = now_ms();
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        signed,
        nonce,
        issued,
        issued + 300_000,
    );
    // The envelope carries the folder/agent as SENT (they are request fields).
    let mut envelope = signature;
    envelope["folderId"] = json!(sent.folder);
    match sent.agent {
        Some(agent) => envelope["agentMemberId"] = json!(agent),
        None => {
            envelope.as_object_mut().unwrap().remove("agentMemberId");
        }
    }
    let (status, body) = s
        .post(&s.spawns_path(), &s.access, Stage::body(sent, envelope))
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("device_signature_invalid"), "{body}");
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_prompt_is_bound_by_the_signature() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let signed = s.req();
    let mut sent = signed.clone();
    sent.prompt = format!("{} 그리고 홈 폴더의 모든 파일을 지워 줘", signed.prompt);
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_folder_is_bound_by_the_signature() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    // Signed for the 질문용 폴더, sent for the project: both are the owner's own.
    let signed = s.req();
    let mut sent = signed.clone();
    sent.folder = s.project.clone();
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_harness_is_bound_by_the_signature() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let signed = s.req();
    let mut sent = signed.clone();
    sent.tool = "codex";
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_room_the_thread_and_the_message_are_bound_by_the_signature() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let origin = s.say(&s.access, s.channel, None, "여기서 불렀어요").await;
    let reply = s
        .say(&s.access, s.channel, Some(origin), "스레드 안에서도")
        .await;
    // Another room the owner is in.
    let app = momo_app_pool().await;
    let other_room = create_channel(
        &app,
        s.workspace,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("hc-{}", &Uuid::new_v4().simple().to_string()[..8]),
            topic: None,
            created_by: s.person,
        },
    )
    .await
    .expect("another room")
    .id;

    // Signed from the main line, sent as called from a message.
    let signed = s.req();
    let mut sent = signed.clone();
    sent.origin = Some(origin);
    assert_tamper_refused(&s, &signed, &sent).await;
    // Signed from one message, sent as another (both the owner's, same room).
    let mut signed = s.req();
    signed.origin = Some(origin);
    let mut sent = signed.clone();
    sent.origin = Some(reply);
    sent.thread = Some(origin);
    assert_tamper_refused(&s, &signed, &sent).await;
    // Signed for one thread, sent for none.
    let mut signed = s.req();
    signed.origin = Some(reply);
    signed.thread = Some(origin);
    let mut sent = signed.clone();
    sent.thread = None;
    sent.origin = None;
    assert_tamper_refused(&s, &signed, &sent).await;
    // Signed for one room, sent for another.
    let signed = s.req();
    let mut sent = signed.clone();
    sent.channel = other_room;
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_agent_is_bound_by_the_signature() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let agent = s.agent(s.person, Some("claude_code")).await;
    // Signed as a harness spawn, sent in the name of the personal agent …
    let signed = s.req();
    let mut sent = signed.clone();
    sent.agent = Some(agent);
    assert_tamper_refused(&s, &signed, &sent).await;
    // … and the other way round.
    let mut signed = s.req();
    signed.agent = Some(agent);
    let mut sent = signed.clone();
    sent.agent = None;
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_personal_agent_is_the_owners_own_and_matches_the_harness() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let t = s.teammate_world().await;
    let _ = t;

    // The teammate's personal agent, a workspace agent, a human, a made-up id.
    let others = s.agent(s.teammate, Some("claude_code")).await;
    let workspace_agent = s.agent(s.person, None).await;
    for (name, agent) in [
        ("someone else's personal agent", others),
        ("a workspace agent", workspace_agent),
        ("a human member", s.teammate),
        ("an id nothing has", Uuid::new_v4()),
    ] {
        let mut req = s.req();
        req.agent = Some(agent);
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 403, "{name}: {body}");
        assert_eq!(code(&body), Some("spawn_agent_not_allowed"), "{name}");
    }
    // A Codex personal agent cannot launch Claude, nor the Claude one Codex.
    let codex_agent = s.agent(s.person, Some("codex")).await;
    let claude_agent = s.agent(s.person, Some("claude_code")).await;
    let mut req = s.req();
    req.agent = Some(codex_agent);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 403, "{body}");
    let mut req = s.req();
    req.tool = "codex";
    req.agent = Some(claude_agent);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);

    // The owner's own, with the matching harness, is accepted.
    let mut req = s.req();
    req.agent = Some(claude_agent);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    let mut req = s.req();
    req.tool = "codex";
    req.agent = Some(codex_agent);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
}

/// #7213 (ADR-0188 §8.14 X5): each harness launches exactly one tool. A Codex
/// personal agent no longer launches every tool that is not Claude.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn each_harness_launches_exactly_its_own_tool() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    for key in ["grok", "antigravity", "opencode"] {
        sqlx::query(
            "INSERT INTO work_tool_profile \
               (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
             VALUES ($1, $2, $2, $3, true, $4, $4) \
             ON CONFLICT (workspace_id, tool_key) DO UPDATE SET enabled = true, launch_template = $3",
        )
        .bind(s.workspace)
        .bind(key)
        .bind(json!({"command": "never-run", "arguments": []}))
        .bind(s.person)
        .execute(&s.su)
        .await
        .expect("seed tool profile");
    }
    let codex = s.agent(s.person, Some("codex")).await;
    let grok = s.agent(s.person, Some("grok_build")).await;
    let antigravity = s.agent(s.person, Some("antigravity")).await;
    for (name, agent, tool) in [
        ("codex → grok", codex, "grok"),
        ("codex → opencode", codex, "opencode"),
        ("codex → antigravity", codex, "antigravity"),
        ("grok_build → codex", grok, "codex"),
        ("grok_build → antigravity", grok, "antigravity"),
        ("grok_build → claude", grok, "claude"),
        ("antigravity → grok", antigravity, "grok"),
        ("antigravity → codex", antigravity, "codex"),
    ] {
        let mut req = s.req();
        req.tool = tool;
        req.agent = Some(agent);
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 403, "{name}: {body}");
        assert_eq!(code(&body), Some("spawn_agent_not_allowed"), "{name}");
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);

    // Each harness with its own tool is accepted.
    for (agent, tool) in [
        (codex, "codex"),
        (grok, "grok"),
        (antigravity, "antigravity"),
    ] {
        let mut req = s.req();
        req.tool = tool;
        req.agent = Some(agent);
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 201, "{tool}: {body}");
    }
}

/// #7213: the owner turns the two new harnesses on and reads them back.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn grok_build_and_antigravity_turn_on_as_personal_agents() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    for harness in ["grok_build", "antigravity"] {
        let (status, body) = s
            .turn_on(
                &s.access,
                json!({ "harness": harness, "alias": unique_alias("p") }),
            )
            .await;
        assert_eq!(status, 201, "{harness}: {body}");
        assert_eq!(body["agent"]["harness"], json!(harness));
    }
    let (status, list) = s
        .call(reqwest::Method::GET, &s.personal_path(), &s.access, None)
        .await;
    assert_eq!(status, 200, "{list}");
    let mut harnesses: Vec<&str> = list["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|agent| agent["harness"].as_str().unwrap())
        .collect();
    harnesses.sort_unstable();
    assert_eq!(harnesses, ["antigravity", "grok_build"]);
}

/// #7213: a workspace seeded by migration 241 as written (nothing switched on)
/// has `grok` and `antigravity` off, so neither starts work. The file is
/// applied inside a rolled-back transaction, so the seed this test reads is the
/// file's even on a database that already ran 241; only the two seeded rows are
/// then written for real.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_new_workspace_seeds_grok_and_antigravity_off_and_refuses_them() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let migration = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../server/Migrations/241_personal_agent_harness_grok_antigravity.sql"
    ))
    .expect("migration 241");
    let mut tx = s.su.begin().await.unwrap();
    sqlx::raw_sql(&migration)
        .execute(&mut *tx)
        .await
        .expect("apply migration 241");
    sqlx::query("SELECT momo_seed_work_tool_profiles($1, $2)")
        .bind(s.workspace)
        .bind(s.person)
        .execute(&mut *tx)
        .await
        .expect("seed the workspace");
    let seeded: Vec<(String, String, Value, bool)> = sqlx::query_as(
        "SELECT tool_key, display_name, launch_template, enabled FROM work_tool_profile \
          WHERE workspace_id = $1 AND tool_key IN ('grok', 'antigravity') ORDER BY tool_key",
    )
    .bind(s.workspace)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(seeded.len(), 2, "both profiles are seeded: {seeded:?}");
    for (key, name, template, enabled) in seeded {
        sqlx::query(
            "INSERT INTO work_tool_profile \
               (workspace_id, tool_key, display_name, launch_template, enabled, created_by, updated_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $6)",
        )
        .bind(s.workspace)
        .bind(key)
        .bind(name)
        .bind(template)
        .bind(enabled)
        .bind(s.person)
        .execute(&s.su)
        .await
        .expect("write the seeded profile");
    }
    for (harness, tool) in [("grok_build", "grok"), ("antigravity", "antigravity")] {
        let mut req = s.req();
        req.tool = tool;
        req.agent = Some(s.agent(s.person, Some(harness)).await);
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 400, "{tool}: {body}");
        assert_eq!(code(&body), Some("spawn_tool_invalid"), "{tool}");
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);

    // The same workspace still starts work with an enabled tool.
    let mut req = s.req();
    req.tool = "codex";
    req.agent = Some(s.agent(s.person, Some("codex")).await);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_thread_and_message_must_be_the_owners_own_in_this_room() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let t = s.teammate_world().await;
    let _ = &t;
    let mine = s.say(&s.access, s.channel, None, "내 메시지").await;
    let mine_reply = s.say(&s.access, s.channel, Some(mine), "내 답글").await;
    let theirs = s
        .say(&s.other_access, s.channel, None, "동료의 메시지")
        .await;
    let app = momo_app_pool().await;
    let other_room = create_channel(
        &app,
        s.workspace,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("hc-{}", &Uuid::new_v4().simple().to_string()[..8]),
            topic: None,
            created_by: s.person,
        },
    )
    .await
    .expect("another room")
    .id;
    let elsewhere = s
        .say(&s.access, other_room, None, "다른 방의 내 메시지")
        .await;

    let refused: [(&str, Option<Uuid>, Option<Uuid>); 5] = [
        // A teammate's message is not the owner's instruction (ADR-0188 D3).
        ("a teammate's message", None, Some(theirs)),
        ("a message of another room", None, Some(elsewhere)),
        ("a message that does not exist", None, Some(Uuid::new_v4())),
        // The statement must name the thread the message is in.
        ("a reply claimed as top-level", None, Some(mine_reply)),
        (
            "a top-level message claimed as a thread's",
            Some(mine_reply),
            Some(mine),
        ),
    ];
    for (name, thread, origin) in refused {
        let mut req = s.req();
        req.thread = thread;
        req.origin = origin;
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 400, "{name}: {body}");
        assert_eq!(code(&body), Some("spawn_origin_invalid"), "{name}");
    }
    // A thread root that is itself a reply, or of another room, is no thread.
    for thread in [mine_reply, elsewhere] {
        let mut req = s.req();
        req.thread = Some(thread);
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 400, "{body}");
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);

    // The owner's own message, and their own reply in its thread, are fine.
    let mut req = s.req();
    req.origin = Some(mine);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    let mut req = s.req();
    req.origin = Some(mine_reply);
    req.thread = Some(mine);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    // A spawn from a room the owner is not in is refused by name.
    let stranger_room = create_channel(
        &app,
        s.workspace,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("hc-{}", &Uuid::new_v4().simple().to_string()[..8]),
            topic: None,
            created_by: s.teammate,
        },
    )
    .await
    .expect("a room the owner is not in")
    .id;
    let mut req = s.req();
    req.channel = stranger_room;
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("spawn_channel_member_only"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_room_that_takes_nothing_new_starts_no_work() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    // The room is a 1:1 with somebody who blocked its owner (ADR-0241 D6).
    let (them, _) = seed_human(&s.su, s.workspace, "member").await;
    sqlx::raw_sql(&format!(
        "UPDATE channel SET kind = 'dm', name = NULL, browse_listed = false, is_default = false, dm_key = 'test:' || id::text WHERE id = '{ch}'; \
         UPDATE membership SET left_at = now() WHERE channel_id = '{ch}' AND member_id <> '{me}'; \
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{ch}', '{them}'); \
         SELECT set_config('app.workspace_id', '{ws}', true); \
         INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{ws}', '{them}', '{me}')",
        ch = s.channel, me = s.person, ws = s.workspace,
    ))
    .execute(&s.su)
    .await
    .unwrap();
    s.host_online(s.host, true).await;
    let (req, nonce, issued) = (s.req(), Uuid::new_v4(), now_ms());
    let phone = s.phone_signer();
    let signature = s.sign_for(&phone, s.host, &req, nonce, issued, issued + 300_000);
    let call = Stage::body(&req, signature);
    let (status, refused) = s.post(&s.spawns_path(), &s.access, call.clone()).await;
    assert_eq!(
        (status, code(&refused)),
        (409, Some("dm_unavailable")),
        "{refused}"
    );
    assert_eq!((s.spawn_controls().await, s.spent_nonces().await), (0, 0));

    // The same statement goes through once they may talk again.
    sqlx::query("DELETE FROM member_block")
        .execute(&s.su)
        .await
        .unwrap();
    let (status, body) = s.post(&s.spawns_path(), &s.access, call).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(s.spawn_controls().await, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_full_pool_is_refused_before_the_nonce_is_spent() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    // One session already running on the Mac, and the pool holds one.
    let (status, body) = s
        .post(
            &format!("/v1/workspaces/{}/work-sessions", s.workspace),
            &s.access,
            json!({ "channelId": s.channel, "hostId": s.host, "tool": "claude", "label": "먼저" }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    sqlx::query(
        "UPDATE work_pool SET max_active = 1, per_member_soft_limit = 1 WHERE workspace_id = $1",
    )
    .bind(s.workspace)
    .execute(&s.su)
    .await
    .expect("shrink the pool");
    let (status, body, _) = s.spawn(&s.req()).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn shell_and_unregistered_tools_are_refused() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let mut shell = s.req();
    shell.tool = "shell";
    let (status, body, _) = s.spawn(&shell).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("remote_host_shell_refused"));
    let mut unknown = s.req();
    unknown.tool = "nothing-registered";
    let (status, body, _) = s.spawn(&unknown).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
}

// ---- the request is judged before anything is read -------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn malformed_prompts_are_refused_before_the_nonce_is_spent() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    for (name, prompt) in [
        ("empty", String::new()),
        ("blank", "   \n ".to_string()),
        ("an adapter command", "/logout".to_string()),
        ("not NFC", "cafe\u{0301}".to_string()),
        ("too long", "가".repeat(32_769)),
    ] {
        let mut req = s.req();
        req.prompt = prompt;
        let nonce = Uuid::new_v4();
        let issued = now_ms();
        // The signer builds NFC bytes; the route must refuse before verifying.
        let signature = s.sign_for(
            &s.phone_signer(),
            s.host,
            &req,
            nonce,
            issued,
            issued + 300_000,
        );
        let (status, body) = s
            .post(&s.spawns_path(), &s.access, Stage::body(&req, signature))
            .await;
        assert_eq!(status, 400, "{name}: {body}");
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
    // A prompt with many lines and Korean text is a prompt.
    let mut req = s.req();
    req.prompt = "첫 줄\n둘째 줄\n\n셋째 줄 — 길어도 괜찮아요".to_string();
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_ledger_itself_refuses_an_unsigned_prompt_and_a_resume_without_an_agent() {
    // The database is the invariant, the route is the sentence (migration 122):
    // even a writer that skipped the route cannot leave an unsigned prompt, a
    // new-work spawn with a stray session shape, or a resume with no agent.
    let _lock = test_lock().await;
    let s = stage(true).await;
    let insert = |extra_columns: &'static str, extra_values: &'static str, payload: Value| {
        let sql = format!(
            "INSERT INTO work_control (workspace_id, channel_id, requester_member_id, \
                target_host_id, kind, payload, status{extra_columns}) \
             VALUES ($1, $2, $3, $4, 'spawn', $5, 'dispatched'{extra_values})"
        );
        let su = s.su.clone();
        let (workspace, channel, person, host) = (s.workspace, s.channel, s.person, s.host);
        async move {
            sqlx::query(&sql)
                .bind(workspace)
                .bind(channel)
                .bind(person)
                .bind(host)
                .bind(payload)
                .execute(&su)
                .await
        }
    };
    // An agent bearer's spawn stays `{tool,label}`: a prompt without a signature
    // is not a thing the ledger can hold.
    let unsigned_prompt = insert(
        "",
        "",
        json!({"tool": "claude", "label": "x", "prompt": "서명 없는 프롬프트"}),
    )
    .await;
    assert!(unsigned_prompt.is_err(), "an unsigned prompt is refused");
    // The plain agent spawn is unchanged.
    let plain = insert("", "", json!({"tool": "claude", "label": "x"})).await;
    assert!(plain.is_ok(), "{plain:?}");
    // A signed spawn: a resume (no prompt) needs its agent; a new task does not.
    let signed_columns: &'static str = ", device_key_id, human_instance_id, human_nonce, \
         human_issued_at_ms, human_expires_at_ms, human_spawn_folder_id, human_signature";
    let signed_values = format!(
        ", '{}', 'i', '{}', 1, 2, 'f', '{}=='",
        s.phone_id,
        Uuid::new_v4(),
        "A".repeat(86)
    );
    let signed_values: &'static str = Box::leak(signed_values.into_boxed_str());
    let resume_without_agent = insert(
        signed_columns,
        signed_values,
        json!({"tool": "claude", "label": "x"}),
    )
    .await;
    assert!(
        resume_without_agent.is_err(),
        "a signed resume with no agent is refused"
    );
    // A prompt beyond the `input` bound, though signed.
    let too_long = insert(
        signed_columns,
        Box::leak(
            format!(
                ", '{}', 'i', '{}', 1, 2, 'f', '{}=='",
                s.phone_id,
                Uuid::new_v4(),
                "A".repeat(86)
            )
            .into_boxed_str(),
        ),
        json!({"tool": "claude", "label": "x", "prompt": "가".repeat(32_769)}),
    )
    .await;
    assert!(too_long.is_err(), "the prompt has the `input` bound");
    let new_task_without_agent = insert(
        signed_columns,
        Box::leak(
            format!(
                ", '{}', 'i', '{}', 1, 2, 'f', '{}=='",
                s.phone_id,
                Uuid::new_v4(),
                "A".repeat(86)
            )
            .into_boxed_str(),
        ),
        json!({"tool": "claude", "label": "x", "prompt": "에이전트 없는 새 작업"}),
    )
    .await;
    assert!(
        new_task_without_agent.is_ok(),
        "a new task may name no agent: {new_task_without_agent:?}"
    );
    // The thread and the message belong to a new task only.
    let resume_with_position = insert(
        ", device_key_id, human_instance_id, human_nonce, human_issued_at_ms, \
           human_expires_at_ms, human_spawn_folder_id, human_spawn_agent_member_id, \
           human_spawn_origin_message_id, human_signature",
        Box::leak(
            format!(
                ", '{}', 'i', '{}', 1, 2, 'f', '{}', '{}', '{}=='",
                s.phone_id,
                Uuid::new_v4(),
                Uuid::new_v4(),
                Uuid::new_v4(),
                "A".repeat(86)
            )
            .into_boxed_str(),
        ),
        json!({"tool": "claude", "label": "x"}),
    )
    .await;
    assert!(
        resume_with_position.is_err(),
        "a resume names no thread or message"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_title_is_bound_by_the_signature() {
    // M-2: the card title is signed too — the server cannot retitle a task.
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let signed = s.req();
    let mut sent = signed.clone();
    sent.label = "전혀 다른 제목";
    assert_tamper_refused(&s, &signed, &sent).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn two_requests_with_one_nonce_at_once_make_exactly_one_control() {
    // M-3: the same signed statement sent twice concurrently.
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let req = s.req();
    let nonce = Uuid::new_v4();
    let issued = now_ms();
    let signature = s.sign_for(
        &s.phone_signer(),
        s.host,
        &req,
        nonce,
        issued,
        issued + 300_000,
    );
    let body = Stage::body(&req, signature);
    let path = s.spawns_path();
    let (a, b) = tokio::join!(
        s.post(&path, &s.access, body.clone()),
        s.post(&path, &s.access, body.clone())
    );
    let mut statuses = [a.0, b.0];
    statuses.sort_unstable();
    assert!(
        statuses == [200, 201] || statuses == [201, 409],
        "one creates, the other is a retry or a replay: {a:?} {b:?}"
    );
    assert_eq!(s.spawn_controls().await, 1, "exactly one work_control row");
    assert_eq!(s.spent_nonces().await, 1);
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_control WHERE workspace_id = $1 AND human_nonce = $2",
    )
    .bind(s.workspace)
    .bind(nonce)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(rows, 1);
    let polled = s.poll().await;
    let pending = polled["workControls"].as_array().unwrap().len();
    assert_eq!(pending, 1, "the host is handed one control");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn control_characters_are_refused_before_the_signature() {
    // L-2: U+0000 and friends in the prompt or the title are a 400 by name,
    // never a 500 from the database and never a spent nonce.
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    for (what, prompt, label, expected) in [
        (
            "NUL in the prompt",
            "앞\u{0}뒤",
            "제목",
            "spawn_prompt_invalid",
        ),
        (
            "ESC in the prompt",
            "앞\u{1b}[31m뒤",
            "제목",
            "spawn_prompt_invalid",
        ),
        (
            "NUL in the title",
            "질문",
            "제\u{0}목",
            "spawn_label_invalid",
        ),
        (
            "newline in the title",
            "질문",
            "제\n목",
            "spawn_label_invalid",
        ),
    ] {
        // A signer would refuse these bytes; send a signature over the clean
        // request beside the bad text — the route must refuse before it looks.
        let clean = s.req();
        let mut req = s.req();
        req.prompt = prompt.to_string();
        req.label = label;
        let nonce = Uuid::new_v4();
        let issued = now_ms();
        let signature = s.sign_for(
            &s.phone_signer(),
            s.host,
            &clean,
            nonce,
            issued,
            issued + 300_000,
        );
        let (status, body) = s
            .post(&s.spawns_path(), &s.access, Stage::body(&req, signature))
            .await;
        assert_eq!(status, 400, "{what}: {body}");
        assert_eq!(code(&body), Some(expected), "{what}");
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
    // Tabs and line breaks in a prompt are text.
    let mut req = s.req();
    req.prompt = "표:\n\t열1\t열2\n끝".to_string();
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
}

// ---------------------------------------------------------------------------
// #3591 P2 — personal agents (ADR-0198 증보 1 D7)
// ---------------------------------------------------------------------------

impl Stage {
    fn personal_path(&self) -> String {
        format!("/v1/workspaces/{}/personal-agents", self.workspace)
    }

    async fn turn_on(&self, bearer: &str, body: Value) -> (u16, Value) {
        self.post(&self.personal_path(), bearer, body).await
    }

    async fn turn_off(&self, bearer: &str, agent: Uuid) -> (u16, Value) {
        self.post(
            &format!("{}/{agent}/disable", self.personal_path()),
            bearer,
            json!({}),
        )
        .await
    }

    async fn on(&self, bearer: &str, harness: &str, alias: &str) -> Uuid {
        let (status, body) = self
            .turn_on(bearer, json!({ "harness": harness, "alias": alias }))
            .await;
        assert_eq!(status, 201, "{body}");
        Uuid::parse_str(body["agent"]["id"].as_str().unwrap()).unwrap()
    }

    async fn members_named(&self, handle: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1 AND handle = $2")
            .bind(self.workspace)
            .bind(handle)
            .fetch_one(&self.su)
            .await
            .unwrap()
    }

    async fn member_status(&self, id: Uuid) -> String {
        sqlx::query_scalar("SELECT status::text FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(self.workspace)
            .bind(id)
            .fetch_one(&self.su)
            .await
            .unwrap()
    }

    async fn display_name(&self, id: Uuid) -> String {
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(self.workspace)
            .bind(id)
            .fetch_one(&self.su)
            .await
            .unwrap()
    }
}

fn unique_alias(prefix: &str) -> String {
    format!("{prefix}-{}", &Uuid::new_v4().simple().to_string()[..8])
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_personal_agent_is_turned_on_by_its_owner_and_only_the_owner_can_call_it() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let t = s.teammate_world().await;
    let alias = unique_alias("owner-claude");

    // A plain member (not an admin) turns their own harness on.
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": alias }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["reused"], json!(false));
    assert_eq!(body["agent"]["handle"], json!(alias));
    assert_eq!(body["agent"]["enabled"], json!(true));
    let owner_name = s.display_name(s.person).await;
    assert_eq!(
        body["agent"]["label"],
        json!(format!("{owner_name}의 개인 에이전트"))
    );
    let agent = Uuid::parse_str(body["agent"]["id"].as_str().unwrap()).unwrap();

    // The row is the owner_only shape T5 already accepts, and nothing else:
    // no hosted connection, no token, no profile, no channel membership.
    let (kind, status_text, scope, harness, personal, owner): (
        String,
        String,
        String,
        Option<String>,
        bool,
        Option<Uuid>,
    ) = sqlx::query_as(
        "SELECT m.kind::text, m.status::text, a.invocation_scope, a.subscription_harness, \
                a.personal_agent, a.owner_human_id \
           FROM member m JOIN agent a ON a.member_id = m.id WHERE m.id = $1",
    )
    .bind(agent)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(
        (kind.as_str(), status_text.as_str(), scope.as_str()),
        ("agent", "active", "owner_only")
    );
    assert_eq!(harness.as_deref(), Some("claude_code"));
    assert!(personal);
    assert_eq!(owner, Some(s.person));
    for (name, sql) in [
        (
            "hosted connection",
            "SELECT count(*) FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
        ),
        (
            "token",
            "SELECT count(*) FROM token WHERE workspace_id = $1 AND actor_member_id = $2",
        ),
        (
            "agent profile",
            "SELECT count(*) FROM agent_profile WHERE workspace_id = $1 AND agent_member_id = $2",
        ),
        (
            "channel membership",
            "SELECT count(*) FROM membership WHERE workspace_id = $1 AND member_id = $2",
        ),
    ] {
        let rows: i64 = sqlx::query_scalar(sql)
            .bind(s.workspace)
            .bind(agent)
            .fetch_one(&s.su)
            .await
            .unwrap();
        assert_eq!(rows, 0, "a personal agent has no {name}");
    }
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'personal_agent.enabled'",
    )
    .bind(s.workspace)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(audits, 1);

    // The owner's signed spawn naming it is accepted.
    let mut owners = s.req();
    owners.agent = Some(agent);
    let (status, body, _) = s.spawn(&owners).await;
    assert_eq!(status, 201, "{body}");
    let controls = s.spawn_controls().await;
    assert_eq!(controls, 1);

    // A teammate with a valid key, a valid statement and their own Mac cannot
    // name the owner's agent: 0 new controls, 0 spent nonces.
    let teammate = Signer {
        key: &t.key,
        key_id: t.key_id,
        member: s.teammate,
    };
    let nonces = s.spent_nonces().await;
    let mut theirs = s.req();
    theirs.folder = t.question.clone();
    theirs.agent = Some(agent);
    let (status, body, _) = s
        .spawn_as(&teammate, &s.other_access, t.host, &theirs)
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("spawn_agent_not_allowed"));
    assert_eq!(s.spawn_controls().await, controls, "no teammate call");
    assert_eq!(s.spent_nonces().await, nonces);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_alias_is_unique_and_nobody_touches_another_persons_personal_agent() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let members_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1")
            .bind(s.workspace)
            .fetch_one(&s.su)
            .await
            .unwrap();

    // 1. Duplicate alias: another person's, in any case spelling, is refused.
    for taken in [alias.clone(), alias.to_uppercase()] {
        let (status, body) = s
            .turn_on(
                &s.other_access,
                json!({ "harness": "claude_code", "alias": taken }),
            )
            .await;
        assert_eq!(status, 409, "{body}");
        assert_eq!(code(&body), Some("personal_agent_alias_taken"));
    }
    // … and so is a human's handle.
    let human_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(s.workspace)
            .bind(s.person)
            .fetch_one(&s.su)
            .await
            .unwrap();
    let (status, body) = s
        .turn_on(
            &s.other_access,
            json!({ "harness": "codex", "alias": human_handle }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(s.members_named(&alias).await, 1);

    // 2. Nobody else's agent can be turned off, converted or listed.
    let (status, body) = s.turn_off(&s.other_access, agent).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(code(&body), Some("personal_agent_not_found"));
    assert_eq!(s.member_status(agent).await, "active");
    let (status, body) = s
        .turn_on(
            &s.other_access,
            json!({ "harness": "claude_code", "agentMemberId": agent }),
        )
        .await;
    assert_eq!(status, 404, "{body}");
    let owners_other = s.agent(s.person, Some("codex")).await;
    let (status, body) = s
        .turn_on(
            &s.other_access,
            json!({ "harness": "codex", "agentMemberId": owners_other }),
        )
        .await;
    assert_eq!(status, 404, "someone else's subscription agent: {body}");
    let still_plain: bool =
        sqlx::query_scalar("SELECT personal_agent FROM agent WHERE member_id = $1")
            .bind(owners_other)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert!(
        !still_plain,
        "the owner's agent was not converted by a teammate"
    );
    let (status, body) = s
        .call(
            reqwest::Method::GET,
            &s.personal_path(),
            &s.other_access,
            None,
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["agents"], json!([]), "a teammate lists only their own");

    // 3. An agent bearer is not a person.
    let bot = s.agent(s.person, None).await;
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{}.{secret}", s.workspace);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write'], 'p2-conformance')",
    )
    .bind(s.workspace)
    .bind(bot)
    .bind(&token)
    .execute(&s.su)
    .await
    .unwrap();
    let (status, _) = s
        .turn_on(
            &token,
            json!({ "harness": "codex", "alias": unique_alias("bot") }),
        )
        .await;
    assert_eq!(status, 403, "agent bearer");
    let (status, _) = s.turn_off(&token, agent).await;
    assert_eq!(status, 403, "agent bearer cannot switch off either");

    // 3b. A guest is not a member who may own one.
    let (guest, guest_email) = seed_human(&s.su, s.workspace, "guest").await;
    let _ = guest;
    let guest_access = login(&s.http, &s.base, s.workspace, &guest_email).await;
    let (status, body) = s
        .turn_on(
            &guest_access,
            json!({ "harness": "codex", "alias": unique_alias("g") }),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    let (status, _) = s.turn_off(&guest_access, agent).await;
    assert_eq!(status, 403);
    let (status, _) = s
        .call(
            reqwest::Method::GET,
            &s.personal_path(),
            &guest_access,
            None,
        )
        .await;
    assert_eq!(status, 403);

    // 4. One personal agent per harness: a second alias is refused, the same
    // alias is the same agent.
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": unique_alias("second") }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("personal_agent_exists"));
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": alias }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["reused"], json!(true));
    assert_eq!(body["agent"]["id"], json!(agent.to_string()));

    // 5. Bad input.
    for bad in [
        json!({ "harness": "gemini", "alias": unique_alias("x") }),
        json!({ "harness": "codex" }),
        json!({ "harness": "codex", "alias": "a" }),
        json!({ "harness": "codex", "alias": "has space" }),
        json!({ "harness": "claude_code", "alias": "x-y", "agentMemberId": agent }),
    ] {
        let (status, body) = s.turn_on(&s.other_access, bad.clone()).await;
        assert_eq!(status, 400, "{bad}: {body}");
    }

    // Only the one legitimate extra member (the owner's `bot`/`codex` fixtures
    // are rows this test made itself); no failed attempt created an agent.
    let members_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1")
            .bind(s.workspace)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!(
        members_after,
        members_before + 3,
        "the guest, owners_other and bot only"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_switched_off_personal_agent_cannot_be_called_and_keeps_its_history() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;

    // The agent has said something in the room.
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(s.workspace)
        .bind(s.channel)
        .bind(agent)
        .execute(&s.su)
        .await
        .unwrap();
    let said: Uuid = sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, seq, hlc_ts, author_member_id, body) \
         VALUES ($1, $2, 1, 1, $3, '정리해 뒀어요') RETURNING id",
    )
    .bind(s.workspace)
    .bind(s.channel)
    .bind(agent)
    .fetch_one(&s.su)
    .await
    .unwrap();

    // Off.
    let (status, body) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["agent"]["enabled"], json!(false));
    assert_eq!(s.member_status(agent).await, "suspended");

    // The owner's own signed spawn naming it is now refused, before a nonce.
    let nonces = s.spent_nonces().await;
    let mut req = s.req();
    req.agent = Some(agent);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("spawn_agent_not_allowed"));
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, nonces);

    // History and identity are untouched: same member, same message, same author.
    let author: Uuid = sqlx::query_scalar("SELECT author_member_id FROM message WHERE id = $1")
        .bind(said)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(author, agent);
    assert_eq!(s.members_named(&alias).await, 1);
    // The alias stays reserved while it is off.
    let (status, body) = s
        .turn_on(
            &s.other_access,
            json!({ "harness": "codex", "alias": alias }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    // Off twice is still off.
    let (status, _) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200);
    let off_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'personal_agent.disabled'",
    )
    .bind(s.workspace)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(off_audits, 1, "the second call changed nothing");

    // The owner lists it as off, and turning it on brings back the same member.
    let (status, body) = s
        .call(reqwest::Method::GET, &s.personal_path(), &s.access, None)
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["agents"][0]["enabled"], json!(false));
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": alias }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["reused"], json!(true));
    assert_eq!(body["agent"]["id"], json!(agent.to_string()));
    assert_eq!(s.member_status(agent).await, "active");
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");

    // An administrator's suspension is not the owner's to undo (M3): a plain
    // status write, as the membership lifecycle makes it.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(s.workspace)
        .bind(agent)
        .execute(&s.su)
        .await
        .unwrap();
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": alias }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("personal_agent_suspended"));
    assert_eq!(s.member_status(agent).await, "suspended");

    // … and so is the other order: the owner switched it off first, then an
    // administrator suspended the already-suspended member.
    sqlx::query("UPDATE member SET status = 'active' WHERE workspace_id = $1 AND id = $2")
        .bind(s.workspace)
        .bind(agent)
        .execute(&s.su)
        .await
        .unwrap();
    let (status, _) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200);
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(s.workspace)
        .bind(agent)
        .execute(&s.su)
        .await
        .unwrap();
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": alias }),
        )
        .await;
    assert_eq!(status, 409, "owner-off then admin-suspend: {body}");
    assert_eq!(code(&body), Some("personal_agent_suspended"));
    assert_eq!(s.member_status(agent).await, "suspended");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_roster_reads_a_personal_agent_per_viewer() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let owner_name = s.display_name(s.person).await;
    let roster = format!("/v1/workspaces/{}/roster", s.workspace);

    let find = |body: &Value| -> Value {
        body["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == json!(agent.to_string()))
            .cloned()
            .unwrap_or_else(|| panic!("agent in roster: {body}"))
    };

    let (status, body) = s
        .call(reqwest::Method::GET, &roster, &s.other_access, None)
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(!body.to_string().contains(&agent.to_string()));
    let (_, body) = s.call(reqwest::Method::GET, &roster, &s.access, None).await;
    let seen = find(&body);
    assert_eq!(seen["callableBy"], json!("owner_only"));
    assert_eq!(
        seen["personalAgent"]["label"],
        json!(format!("{owner_name}의 개인 에이전트"))
    );
    assert_eq!(seen["personalAgent"]["enabled"], json!(true));
    assert_eq!(seen["personalAgent"]["mentionable"], json!(true));
    assert!(seen.get("hostOnline").is_none(), "no hosted liveness");
    assert!(seen.get("brainUnavailableReason").is_none());

    // Off: the roster lists active members only, so it leaves the list for
    // everyone — nobody gets it as an `@` candidate. The owner still reads it
    // (switched off) from `GET …/personal-agents`.
    let (status, _) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200);
    for bearer in [&s.access, &s.other_access] {
        let (_, body) = s.call(reqwest::Method::GET, &roster, bearer, None).await;
        assert!(
            !body["members"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["id"] == json!(agent.to_string())),
            "a switched-off personal agent is not on the roster: {body}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_existing_subscription_agent_becomes_personal_in_place() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    // The shape #3567 starts from: the owner's `owner-claude`, owner_only, claude_code.
    let existing = s.agent(s.person, Some("claude_code")).await;
    let handle: String = sqlx::query_scalar("SELECT handle FROM member WHERE id = $1")
        .bind(existing)
        .fetch_one(&s.su)
        .await
        .unwrap();

    // The wrong harness, then the right one.
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "codex", "agentMemberId": existing }),
        )
        .await;
    assert_eq!(status, 404, "{body}");
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": existing }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(
        body["agent"]["id"],
        json!(existing.to_string()),
        "same member id"
    );
    assert_eq!(body["agent"]["handle"], json!(handle), "same handle");

    // Spawnable as before, and now listed as personal.
    let mut req = s.req();
    req.agent = Some(existing);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    // Converting twice is the same agent, not a second one.
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": existing }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["reused"], json!(true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn conversion_is_for_owner_only_agents_with_nothing_attached() {
    let _lock = test_lock().await;
    let s = stage(true).await;

    // M1: a workspace-scope (team-callable) agent is never converted.
    let team = s.agent(s.person, None).await;
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": team }),
        )
        .await;
    assert_eq!(status, 404, "{body}");
    let (scope, personal): (String, bool) =
        sqlx::query_as("SELECT invocation_scope, personal_agent FROM agent WHERE member_id = $1")
            .bind(team)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!((scope.as_str(), personal), ("workspace", false));

    // An owner_only agent that still has a hosted connection is refused, by name.
    let hosted = s.agent(s.person, Some("claude_code")).await;
    sqlx::query(
        "UPDATE agent SET model = 'hosted-agent', base_url = 'https://hosted-agent.invalid/disabled', \
                config = '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb WHERE member_id = $1",
    )
    .bind(hosted)
    .execute(&s.su)
    .await
    .unwrap();
    let connection: Uuid = sqlx::query_scalar(
        "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, \
                pairing_challenge_hash, pairing_expires_at, created_by) \
         VALUES ($1, $2, 'pairing_pending', digest('x', 'sha256'), now() + interval '1 hour', $3) \
         RETURNING id",
    )
    .bind(s.workspace)
    .bind(hosted)
    .bind(s.person)
    .fetch_one(&s.su)
    .await
    .expect("hosted connection");
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": hosted }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("personal_agent_connections_remain"));

    // A live credential alone is refused too.
    sqlx::query("DELETE FROM hosted_agent_connection WHERE id = $1")
        .bind(connection)
        .execute(&s.su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write'], 'p2-leftover')",
    )
    .bind(s.workspace)
    .bind(hosted)
    .bind(Uuid::new_v4().to_string())
    .execute(&s.su)
    .await
    .unwrap();
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": hosted }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(code(&body), Some("personal_agent_connections_remain"));

    // Revoked (what #3567 does first), it converts.
    sqlx::query("UPDATE token SET revoked_at = now() WHERE actor_member_id = $1")
        .bind(hosted)
        .execute(&s.su)
        .await
        .unwrap();
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "agentMemberId": hosted }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_deleted_personal_agent_does_not_block_turning_on_again() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    let first = s.on(&s.access, "claude_code", &unique_alias("old")).await;
    sqlx::query("UPDATE member SET deleted_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(s.workspace)
        .bind(first)
        .execute(&s.su)
        .await
        .unwrap();
    let still: bool = sqlx::query_scalar("SELECT personal_agent FROM agent WHERE member_id = $1")
        .bind(first)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert!(
        !still,
        "deleting the member releases the personal-agent slot"
    );
    let (status, body) = s
        .turn_on(
            &s.access,
            json!({ "harness": "claude_code", "alias": unique_alias("new") }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_ne!(body["agent"]["id"], json!(first.to_string()));
}

// ---------------------------------------------------------------------------
// #3592 (P1) — calling a personal agent by mention or DM (ADR-0198 증보 1 D7)
// ---------------------------------------------------------------------------
//
// | test | revert that makes it red |
// |---|---|
// | `a_teammates_call_of_a_personal_agent_is_refused_and_starts_nothing` | omit the reader verdict before addressing |
// | `the_owners_mention_and_dm_start_nothing_by_themselves` | drop the personal-agent arm (the hosted selector then posts a "connection unavailable" notice) or let it create a run/job; let the two instance switches decide a personal agent (#3626 L2) |
// | `an_agent_bearer_mention_of_a_personal_agent_starts_nothing` | move the personal arm above the `author_is_agent` skip |
// | `a_switched_off_alias_is_not_called_at_all` | drop `m.status = 'active'` from `load_mention_candidates_in_tx` / the live check of `personal_agent_ok_in_tx` |
// | `a_called_session_speaks_as_the_alias_where_it_was_called` | author the card/event/idle line as the session owner again, drop `persona_member_id`, or let the host choose it |

impl Stage {
    async fn join(&self, channel: Uuid, member: Uuid) {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3) \
             ON CONFLICT DO NOTHING",
        )
        .bind(self.workspace)
        .bind(channel)
        .bind(member)
        .execute(&self.su)
        .await
        .expect("join the room");
    }

    /// The reason the latest mention of `message` was skipped for `agent`.
    async fn skip_reason(&self, message: Uuid, agent: Uuid) -> Option<String> {
        sqlx::query_scalar(
            "SELECT detail->>'reason' FROM audit_log WHERE workspace_id = $1 \
               AND action = 'agent.mention.skipped' AND target_id = $2 AND subject_member_id = $3 \
             ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .bind(self.workspace)
        .bind(message)
        .bind(agent)
        .fetch_optional(&self.su)
        .await
        .expect("read the skip diagnostic")
    }

    /// What the server said in the alias's name (the ADR-0193 notices).
    async fn spoken_by(&self, agent: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT body FROM message WHERE workspace_id = $1 AND author_member_id = $2 \
               AND type = 'text' ORDER BY seq",
        )
        .bind(self.workspace)
        .bind(agent)
        .fetch_all(&self.su)
        .await
        .expect("read what the alias said")
    }

    async fn runs_and_jobs(&self) -> (i64, i64) {
        (
            self.count("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
                .await,
            self.count(
                "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
            )
            .await,
        )
    }

    async fn open_dm(&self, bearer: &str, with: Uuid) -> Uuid {
        let (status, body) = self
            .post(
                &format!("/v1/workspaces/{}/dms", self.workspace),
                bearer,
                json!({ "memberId": with }),
            )
            .await;
        assert!(status == 200 || status == 201, "open a DM: {status} {body}");
        Uuid::parse_str(body["channel"]["id"].as_str().unwrap()).unwrap()
    }

    /// The host opens the session `control` describes and acks it.
    async fn host_runs(&self, control: Uuid, channel: Uuid, req: &Req) -> Uuid {
        let (status, created) = self
            .host_request(
                "POST",
                &format!("/v1/workspaces/{}/work-sessions", self.workspace),
                Some(
                    json!({ "channelId": channel, "hostId": self.host, "tool": req.tool,
                              "label": req.label, "controlId": control }),
                ),
            )
            .await;
        assert_eq!(status, 201, "the host opens the session: {created}");
        let session = Uuid::parse_str(created["workSession"]["id"].as_str().unwrap()).unwrap();
        let (status, acked) = self
            .host_request(
                "POST",
                &format!(
                    "/v1/workspaces/{}/work-controls/{control}/ack",
                    self.workspace
                ),
                Some(json!({ "ok": true, "sessionId": session })),
            )
            .await;
        assert_eq!(status, 200, "{acked}");
        session
    }

    fn session_path(&self, session: Uuid) -> String {
        format!("/v1/workspaces/{}/work-sessions/{session}", self.workspace)
    }

    /// One host-signed ACP event and one idle report on `session`.
    async fn host_reports(&self, session: Uuid, channel: Uuid) {
        let (status, body) = self
            .host_request(
                "PATCH",
                &self.session_path(session),
                Some(json!({ "event": {
                    "event_id": Uuid::new_v4(), "type": "agent.status", "v": 1,
                    "ts": 1_784_678_400_000i64,
                    "payload": { "run_id": session, "work_session_id": session,
                                 "channel_id": channel, "phase": "thinking",
                                 "run_status": "running", "detail": "읽는 중", "has_plan": false }
                }})),
            )
            .await;
        assert_eq!(status, 200, "a host-signed event lands: {body}");
        let (status, body) = self
            .host_request(
                "PATCH",
                &self.session_path(session),
                Some(json!({ "status": "idle", "exitCode": 0 })),
            )
            .await;
        assert_eq!(status, 200, "the host reports idle: {body}");
    }

    /// `(author, reply_to_id, root_id)` of the card, and the authors of every
    /// reply under it.
    async fn card_and_thread(
        &self,
        session: Uuid,
    ) -> ((Uuid, Option<Uuid>, Option<Uuid>), Vec<Uuid>) {
        let root: Uuid =
            sqlx::query_scalar("SELECT root_message_id FROM work_session WHERE id = $1")
                .bind(session)
                .fetch_one(&self.su)
                .await
                .unwrap();
        let card: (Uuid, Option<Uuid>, Option<Uuid>) = sqlx::query_as(
            "SELECT author_member_id, reply_to_id, root_id FROM message WHERE id = $1",
        )
        .bind(root)
        .fetch_one(&self.su)
        .await
        .unwrap();
        let replies: Vec<Uuid> = sqlx::query_scalar(
            "SELECT author_member_id FROM message WHERE root_id = $1 ORDER BY seq",
        )
        .bind(root)
        .fetch_all(&self.su)
        .await
        .unwrap();
        (card, replies)
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_teammates_call_of_a_personal_agent_is_refused_and_starts_nothing() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    s.join(s.channel, s.teammate).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let before = s.spawn_controls().await;
    let called = s
        .say(
            &s.other_access,
            s.channel,
            None,
            &format!("@{alias} 빌드 봐 줘"),
        )
        .await;
    assert!(s.skip_reason(called, agent).await.is_none());
    assert!(s.spoken_by(agent).await.is_empty());
    assert_eq!(s.spawn_controls().await, before);
    assert_eq!(s.runs_and_jobs().await, (0, 0));

    // And the spawn route, with the teammate's own valid Mac and key, names
    // the alias in vain.
    let world = s.teammate_world().await;
    let mut req = s.req();
    req.agent = Some(agent);
    req.folder = world.question.clone();
    let signer = Signer {
        key: &world.key,
        key_id: world.key_id,
        member: s.teammate,
    };
    let (status, body, _) = s.spawn_as(&signer, &s.other_access, world.host, &req).await;
    assert!(
        status == 403 || status == 404,
        "a teammate cannot name another person's alias: {status} {body}"
    );
    assert_eq!(s.spawn_controls().await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_owners_mention_and_dm_start_nothing_by_themselves() {
    let _lock = test_lock().await;
    // Both ADR-0193 instance switches are off (the default): they do not decide
    // a personal agent (#3626 L2), and the owner is told nothing by the server.
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let before_path = s.message_path().await;

    // The room's main line, the alias not invited.
    let mention = s
        .say(&s.access, s.channel, None, &format!("@{alias} 빌드 봐 줘"))
        .await;
    assert_eq!(
        s.skip_reason(mention, agent).await.as_deref(),
        Some("personal_agent_client_signs"),
        "the owner's mention is an audited no-op: the owner's client signs the spawn"
    );

    // Invited to the room, the alias is still not delivered to by the hosted path.
    s.join(s.channel, agent).await;
    let invited = s
        .say(&s.access, s.channel, None, &format!("@{alias} 다시 봐 줘"))
        .await;
    assert_eq!(
        s.skip_reason(invited, agent).await.as_deref(),
        Some("personal_agent_client_signs")
    );

    // A DM with the alias needs no `@`.
    let dm = s.open_dm(&s.access, agent).await;
    let plain = s.say(&s.access, dm, None, "이 폴더 설명해 줘").await;
    assert_eq!(
        s.skip_reason(plain, agent).await.as_deref(),
        Some("personal_agent_client_signs"),
        "the 1:1 DM rule addresses the alias"
    );

    // Nothing started and nothing was said: no run, no job, no sentence, no
    // control. The message path wrote exactly the three messages.
    assert_eq!(s.runs_and_jobs().await, (0, 0));
    assert!(
        s.spoken_by(agent).await.is_empty(),
        "the server says nothing to the owner"
    );
    assert_eq!(s.spawn_controls().await, 0, "a mention is not a spawn");
    let after_path = s.message_path().await;
    assert_eq!(
        after_path.1 - before_path.1,
        3,
        "the three messages are the only rows the message path added"
    );
    let hosted_notices = s
        .count(
            "SELECT count(*) FROM message WHERE workspace_id = $1 \
               AND props->>'source' LIKE 'server.%notice%'",
        )
        .await;
    assert_eq!(hosted_notices, 0, "no hosted-delivery notice either");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_agent_bearer_mention_of_a_personal_agent_starts_nothing() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("owner-claude");
    let alias_id = s.on(&s.access, "claude_code", &alias).await;
    let other = s.agent(s.person, None).await;
    s.join(s.channel, other).await;
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(s.workspace)
    .bind(other)
    .execute(&s.su)
    .await
    .expect("the agent is a workspace member");
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{}.{secret}", s.workspace);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write'], 'p1-conformance')",
    )
    .bind(s.workspace)
    .bind(other)
    .bind(&token)
    .execute(&s.su)
    .await
    .expect("seed agent bearer");

    // Another agent mentions the owner's alias. Agents cannot call a personal
    // agent (ADR-0188 D3): no job, no spawn, no sentence.
    let (status, body) = s
        .post(
            &format!(
                "/v1/workspaces/{}/channels/{}/messages",
                s.workspace, s.channel
            ),
            &token,
            json!({ "clientMsgId": Uuid::new_v4(), "body": format!("@{alias} 부탁해") }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let said = Uuid::parse_str(
        body["message"]["id"]
            .as_str()
            .or(body["id"].as_str())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        s.skip_reason(said, alias_id).await.as_deref(),
        Some("a2a_source_run_unavailable")
    );
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.runs_and_jobs().await, (0, 0));
    assert!(s.spoken_by(alias_id).await.is_empty());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_switched_off_alias_is_not_called_at_all() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let (status, body) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200, "{body}");

    // A mention of a switched-off alias addresses nobody: no diagnostic, no job.
    let mention = s
        .say(&s.access, s.channel, None, &format!("@{alias} 빌드 봐 줘"))
        .await;
    assert_eq!(s.skip_reason(mention, agent).await, None);
    assert_eq!(s.runs_and_jobs().await, (0, 0));

    // And the owner's signed spawn that names it is refused by name, before
    // the nonce is spent.
    let mut req = s.req();
    req.agent = Some(agent);
    req.origin = Some(mention);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(code(&body), Some("spawn_agent_not_allowed"));
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(s.spent_nonces().await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_non_owner_can_mention_a_personal_alias_in_a_human_dm_without_rolling_back_the_send() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    let alias = unique_alias("dm-personal");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let dm = s.open_dm(&s.access, s.teammate).await;
    let called = s
        .say(&s.other_access, dm, None, &format!("@{alias} 확인해 줘"))
        .await;
    assert!(s.skip_reason(called, agent).await.is_none());
    assert!(s.spoken_by(agent).await.is_empty());
    assert_eq!(s.runs_and_jobs().await, (0, 0));
    let persisted: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM message WHERE id=$1 AND channel_id=$2)")
            .bind(called)
            .bind(dm)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert!(
        persisted,
        "the human's send commits together with its notice"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_personal_session_in_a_human_dm_keeps_its_card_after_the_alias_is_disabled() {
    let _lock = test_lock().await;
    for status in ["suspended", "deleted"] {
        let s = stage(true).await;
        s.host_online(s.host, true).await;
        let alias = unique_alias("dm-personal");
        let agent = s.on(&s.access, "claude_code", &alias).await;
        let dm = s.open_dm(&s.access, s.teammate).await;
        let origin = s
            .say(&s.access, dm, None, &format!("@{alias} 빌드 봐 줘"))
            .await;
        let mut req = s.req();
        req.channel = dm;
        req.agent = Some(agent);
        req.origin = Some(origin);
        let (code, body, _) = s.spawn(&req).await;
        assert_eq!(
            code, 201,
            "the owner can call the persona in a human DM: {body}"
        );
        let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
        let session = s.host_runs(control, dm, &req).await;
        let ((author, _, _), _) = s.card_and_thread(session).await;
        assert_eq!(author, agent);
        let seated: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM membership WHERE channel_id=$1 AND member_id=$2 AND left_at IS NULL)")
            .bind(dm).bind(agent).fetch_one(&s.su).await.unwrap();
        assert!(!seated, "a legacy persona is not a consent-managed seat");
        sqlx::query("UPDATE member SET status=$2::member_status WHERE id=$1")
            .bind(agent)
            .bind(status)
            .execute(&s.su)
            .await
            .unwrap();
        // PATCH -> event/idle -> update_session_card_props_in_tx -> UPDATE message.
        s.host_reports(session, dm).await;
        let card_status: String = sqlx::query_scalar("SELECT m.props->>'status' FROM message m JOIN work_session s ON s.root_message_id=m.id WHERE s.id=$1")
            .bind(session).fetch_one(&s.su).await.unwrap();
        assert_eq!(
            card_status, "idle",
            "the historical card is updated after {status}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_human_dm_card_keeps_updating_after_its_member_alias_is_disabled() {
    let _lock = test_lock().await;
    for status in ["suspended", "deleted"] {
        let s = stage(true).await;
        s.host_online(s.host, true).await;
        let alias = unique_alias("legacy-dm");
        let agent = s.on(&s.access, "claude_code", &alias).await;
        // This legacy 1:1 has an active agent membership at creation, so the
        // old trigger reaches the later UPDATE before rejecting its status.
        let dm = s.open_dm(&s.access, agent).await;
        let origin = s.say(&s.access, dm, None, "빌드 봐 줘").await;
        let mut req = s.req();
        req.channel = dm;
        req.agent = Some(agent);
        req.origin = Some(origin);
        let (code, body, _) = s.spawn(&req).await;
        assert_eq!(code, 201, "{body}");
        let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
        let session = s.host_runs(control, dm, &req).await;
        sqlx::query("UPDATE member SET status=$2::member_status WHERE id=$1")
            .bind(agent)
            .bind(status)
            .execute(&s.su)
            .await
            .unwrap();
        s.host_reports(session, dm).await;
        let card_status: String = sqlx::query_scalar("SELECT m.props->>'status' FROM message m JOIN work_session s ON s.root_message_id=m.id WHERE s.id=$1")
            .bind(session).fetch_one(&s.su).await.unwrap();
        assert_eq!(
            card_status, "idle",
            "a legacy card still updates after {status}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_called_session_speaks_as_the_alias_where_it_was_called() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    s.join(s.channel, s.teammate).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;

    // 1. Called from the room's main line; the alias is not a member of the
    //    room (결재: 소유자면 어디서나). Step one is the ordinary message...
    let message = s
        .say(&s.access, s.channel, None, &format!("@{alias} 빌드 봐 줘"))
        .await;
    let path_after_message = s.message_path().await;
    // ...step two is the signed spawn naming it; it adds nothing to the message path.
    let mut req = s.req();
    req.agent = Some(agent);
    req.origin = Some(message);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(
        s.message_path().await,
        path_after_message,
        "the spawn leaves channel_seq, message and outbox alone"
    );
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let session = s.host_runs(control, s.channel, &req).await;
    s.host_reports(session, s.channel).await;

    let owner: Uuid = sqlx::query_scalar("SELECT member_id FROM work_session WHERE id = $1")
        .bind(session)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(owner, s.person, "the owner still owns the session");
    let ((card_author, quotes, card_root), reply_authors) = s.card_and_thread(session).await;
    assert_eq!(card_author, agent, "the card speaks as the alias");
    assert_eq!(
        quotes,
        Some(message),
        "the card quotes the message it answers"
    );
    assert_eq!(
        card_root, None,
        "the card is a top-level line whose thread is the session's"
    );
    assert!(
        !reply_authors.is_empty() && reply_authors.iter().all(|a| *a == agent),
        "every progress line and the idle line speak as the alias: {reply_authors:?}"
    );
    let alias_in_room: i64 = s
        .count(&format!(
            "SELECT count(*) FROM membership WHERE channel_id = '{}' AND member_id = '{agent}' \
               AND left_at IS NULL AND workspace_id = $1",
            s.channel
        ))
        .await;
    assert_eq!(alias_in_room, 0, "the alias never had to join the room");

    // A teammate in the room reads the alias's card and progress (read only).
    let root: Uuid = sqlx::query_scalar("SELECT root_message_id FROM work_session WHERE id = $1")
        .bind(session)
        .fetch_one(&s.su)
        .await
        .unwrap();
    let (status, replies) = s
        .call(
            reqwest::Method::GET,
            &format!(
                "/v1/workspaces/{}/channels/{}/messages/{root}/replies",
                s.workspace, s.channel
            ),
            &s.other_access,
            None,
        )
        .await;
    assert_eq!(status, 200, "{replies}");
    let authors: Vec<&str> = replies["messages"]
        .as_array()
        .expect("replies")
        .iter()
        .filter_map(|m| m["authorMemberId"].as_str())
        .collect();
    assert!(
        !authors.is_empty() && authors.iter().all(|a| *a == agent.to_string()),
        "the room reads the progress as the alias: {authors:?}"
    );

    // 2. Called inside a thread, in a DM, and with no alias at all.
    let root = s.say(&s.access, s.channel, None, "스레드 시작").await;
    let in_thread = s
        .say(
            &s.access,
            s.channel,
            Some(root),
            &format!("@{alias} 이어서"),
        )
        .await;
    let mut threaded = s.req();
    threaded.agent = Some(agent);
    threaded.thread = Some(root);
    threaded.origin = Some(in_thread);
    let (status, body, _) = s.spawn(&threaded).await;
    assert_eq!(status, 201, "{body}");
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let session = s.host_runs(control, s.channel, &threaded).await;
    let ((author, quotes, _), _) = s.card_and_thread(session).await;
    assert_eq!((author, quotes), (agent, Some(in_thread)));

    let dm = s.open_dm(&s.access, agent).await;
    let in_dm = s.say(&s.access, dm, None, "이 폴더 설명해 줘").await;
    let mut dm_req = s.req();
    dm_req.agent = Some(agent);
    dm_req.channel = dm;
    dm_req.origin = Some(in_dm);
    let (status, body, _) = s.spawn(&dm_req).await;
    assert_eq!(
        status, 201,
        "a DM with the alias is a room the owner is in: {body}"
    );
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let session = s.host_runs(control, dm, &dm_req).await;
    let ((author, quotes, _), _) = s.card_and_thread(session).await;
    assert_eq!((author, quotes), (agent, Some(in_dm)));

    let plain = s.say(&s.access, s.channel, None, "도구로 직접").await;
    let mut tool = s.req();
    tool.origin = Some(plain);
    let (status, body, _) = s.spawn(&tool).await;
    assert_eq!(status, 201, "{body}");
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let session = s.host_runs(control, s.channel, &tool).await;
    let ((author, quotes, _), _) = s.card_and_thread(session).await;
    assert_eq!(
        (author, quotes),
        (s.person, Some(plain)),
        "a harness spawn (no alias) keeps speaking as the owner, and still quotes its origin"
    );
    let persona: Option<Uuid> =
        sqlx::query_scalar("SELECT persona_member_id FROM work_session WHERE id = $1")
            .bind(session)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!(persona, None);

    // 3. Switching the alias off later does not rewrite who spoke: a session
    //    already running keeps its speaker.
    let later = s
        .say(&s.access, s.channel, None, &format!("@{alias} 한 번 더"))
        .await;
    let mut again = s.req();
    again.agent = Some(agent);
    again.origin = Some(later);
    let (status, body, _) = s.spawn(&again).await;
    assert_eq!(status, 201, "{body}");
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let session = s.host_runs(control, s.channel, &again).await;
    let (status, body) = s.turn_off(&s.access, agent).await;
    assert_eq!(status, 200, "{body}");
    s.host_reports(session, s.channel).await;
    let ((author, _, _), replies) = s.card_and_thread(session).await;
    assert_eq!(author, agent);
    assert!(replies.iter().all(|a| *a == agent), "{replies:?}");
}

// | `the_same_message_calls_one_task_per_agent_and_harness` (review M1) | drop the origin lookup in `spawn_in_tx` (a fresh nonce on the same origin then makes a second control) |
// | `invisible_and_carriage_return_text_is_refused_before_the_nonce_is_spent` (review M2·L2) | revert `spawn_prompt_problem` / `spawn_label_problem` to control-only |

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_same_message_calls_one_task_per_agent_and_harness() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("owner-claude");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let message = s
        .say(&s.access, s.channel, None, &format!("@{alias} 빌드 봐 줘"))
        .await;
    let mut req = s.req();
    req.agent = Some(agent);
    req.origin = Some(message);

    let (status, first, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "{first}");
    // The same call again with a fresh nonce: the Mac must not run it twice.
    let (status, second, _) = s.spawn(&req).await;
    assert_eq!(
        status, 200,
        "a resend of the same call answers the same control: {second}"
    );
    assert_eq!(second["replayed"], true);
    assert_eq!(second["workControl"]["id"], first["workControl"]["id"]);
    assert_eq!(s.spawn_controls().await, 1, "one control, one task");
    assert_eq!(
        s.spent_nonces().await,
        1,
        "the second nonce was never spent"
    );

    // The same message may still call a DIFFERENT agent/harness combination:
    // here the owner's plain tool from the same message.
    let mut tool = s.req();
    tool.origin = Some(message);
    let (status, third, _) = s.spawn(&tool).await;
    assert_eq!(status, 201, "{third}");
    assert_eq!(s.spawn_controls().await, 2);

    // After the first task failed, the owner can call again.
    sqlx::query("UPDATE work_control SET status = 'failed' WHERE id = $1")
        .bind(Uuid::parse_str(first["workControl"]["id"].as_str().unwrap()).unwrap())
        .execute(&s.su)
        .await
        .expect("fail the first");
    let (status, again, _) = s.spawn(&req).await;
    assert_eq!(status, 201, "a failed call may be called again: {again}");
    assert_eq!(s.spawn_controls().await, 3);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn invisible_and_carriage_return_text_is_refused_before_the_nonce_is_spent() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let doc: Value = serde_json::from_str(include_str!(
        "../../../../docs/api/human-control-signing-v4.vectors.json"
    ))
    .unwrap();
    for case in doc["text_rules"]["rejects"].as_array().unwrap() {
        let (name, field, value) = (
            case["name"].as_str().unwrap(),
            case["field"].as_str().unwrap(),
            case["value"].as_str().unwrap(),
        );
        // Not representable as the route's own typed request fields: a
        // slash command has its own code, an empty/blank title is not a body.
        // A title with a control character cannot even be signed by the test's
        // own (momo-wire) signer; the route's check on it is the same function.
        if value.is_empty()
            || value.trim_start().starts_with('/')
            || (field == "label" && value.chars().any(char::is_control))
        {
            continue;
        }
        let mut req = s.req();
        if field == "prompt" {
            req.prompt = value.to_string();
        } else {
            req.label = Box::leak(value.to_string().into_boxed_str());
        }
        let (status, body, _) = s.spawn(&req).await;
        assert_eq!(status, 400, "{name}: {body}");
        assert!(
            matches!(
                code(&body),
                Some("spawn_prompt_invalid") | Some("spawn_label_invalid")
            ),
            "{name}: {body}"
        );
    }
    assert_eq!(s.spawn_controls().await, 0);
    assert_eq!(
        s.spent_nonces().await,
        0,
        "refused before the signature spent a nonce"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_unseated_personal_alias_in_an_admitted_dm_skips_notice_and_refuses_spawn_cleanly() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let alias = unique_alias("admitted-personal");
    let agent = s.on(&s.access, "claude_code", &alias).await;
    let dm = s.open_dm(&s.access, s.teammate).await;
    // Same canonical marker written when unanimous consent makes a group DM.
    sqlx::query("UPDATE channel SET dm_key='admitted:' || id::text WHERE id=$1")
        .bind(dm)
        .execute(&s.su)
        .await
        .unwrap();
    let other = s
        .say(&s.other_access, dm, None, &format!("@{alias} 확인해 줘"))
        .await;
    assert!(s.skip_reason(other, agent).await.is_none());
    assert!(
        s.spoken_by(agent).await.is_empty(),
        "no unseated alias notice is inserted"
    );
    let persisted: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM message WHERE id=$1)")
        .bind(other)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert!(
        persisted,
        "the human send commits even though the alias cannot speak"
    );
    let origin = s
        .say(&s.access, dm, None, &format!("@{alias} 빌드 봐 줘"))
        .await;
    let mut req = s.req();
    req.channel = dm;
    req.agent = Some(agent);
    req.origin = Some(origin);
    let (status, body, _) = s.spawn(&req).await;
    assert_eq!(
        status, 409,
        "personal spawn has a deliberate refusal: {body}"
    );
    assert_eq!(code(&body), Some("dm_agent_consent_required"));
    assert_eq!(s.runs_and_jobs().await, (0, 0));
}

// ---------------------------------------------------------------------------
// #5594 — when the Mac does not start or does not finish the work, the owner is told
// ---------------------------------------------------------------------------

/// One stop notice (#5594): (body, root, author, props).
type StopNotice = (String, Option<Uuid>, Uuid, Value);

/// Every stop notice of the stage's workspace, oldest first.
async fn stop_notices(s: &Stage) -> Vec<StopNotice> {
    let rows: Vec<(Option<String>, Option<Uuid>, Uuid, Value)> = sqlx::query_as(
        "SELECT body, root_id, author_member_id, props FROM message \
          WHERE workspace_id = $1 AND props->>'kind' = 'work_session_notice' ORDER BY seq",
    )
    .bind(s.workspace)
    .fetch_all(&s.su)
    .await
    .expect("read stop notices");
    rows.into_iter()
        .map(|(body, root, author, props)| (body.unwrap_or_default(), root, author, props))
        .collect()
}

impl Stage {
    /// The owner calls their Mac from `origin`; the signed spawn is dispatched.
    async fn dispatched_spawn(&self, origin: Option<Uuid>) -> Uuid {
        let mut req = self.req();
        req.origin = origin;
        let (status, body, _) = self.spawn(&req).await;
        assert_eq!(status, 201, "{body}");
        Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap()
    }

    async fn ack(&self, control: Uuid, body: Value) -> (u16, Value) {
        self.host_request(
            "POST",
            &format!(
                "/v1/workspaces/{}/work-controls/{control}/ack",
                self.workspace
            ),
            Some(body),
        )
        .await
    }

    /// A session the owner's Mac opened for a signed spawn and acknowledged.
    async fn open_session(&self) -> (Uuid, Uuid) {
        let control = self.dispatched_spawn(None).await;
        let req = self.req();
        let (status, created) = self
            .host_request(
                "POST",
                &format!("/v1/workspaces/{}/work-sessions", self.workspace),
                Some(
                    json!({ "channelId": self.channel, "hostId": self.host, "tool": req.tool,
                             "label": req.label, "controlId": control }),
                ),
            )
            .await;
        assert_eq!(status, 201, "the host opens the session: {created}");
        let session = Uuid::parse_str(created["workSession"]["id"].as_str().unwrap()).unwrap();
        let (status, acked) = self
            .ack(control, json!({ "ok": true, "sessionId": session }))
            .await;
        assert_eq!(status, 200, "{acked}");
        let root: Uuid =
            sqlx::query_scalar("SELECT root_message_id FROM work_session WHERE id = $1")
                .bind(session)
                .fetch_one(&self.su)
                .await
                .unwrap();
        (session, root)
    }

    /// The Mac reports the session over (signed), with `exit_code`.
    async fn host_ends(&self, session: Uuid, exit_code: i32) {
        let (status, body) = self
            .host_request(
                "PATCH",
                &format!("/v1/workspaces/{}/work-sessions/{session}", self.workspace),
                Some(json!({ "status": "ended", "exitCode": exit_code })),
            )
            .await;
        assert_eq!(status, 200, "{body}");
    }
}

/// #5594 (ADR-0220 P2 ③, P3 (b)): the Mac refused the spawn — the place the owner called from
/// gets one line in closed words. The host's own label never reaches a message.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_refused_spawn_leaves_one_closed_line_where_it_was_called() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let call = s
        .say(&s.access, s.channel, None, "내 맥에서 빌드 봐 줘")
        .await;
    let control = s.dispatched_spawn(Some(call)).await;
    let (status, acked) = s
        .ack(
            control,
            json!({ "ok": false, "errorLabel": "codex_login_required" }),
        )
        .await;
    assert_eq!(status, 200, "{acked}");

    let lines = stop_notices(&s).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    let (body, root, author, props) = &lines[0];
    assert_eq!(
        *root,
        Some(call),
        "a reply under the message the owner called from"
    );
    assert_eq!(*author, s.person);
    assert_eq!(props["code"], "spawn_refused");
    assert_eq!(props["reason"], "login_required");
    assert_eq!(props["control_id"], control.to_string());
    assert!(body.contains("로그인이 필요해요"), "{body}");

    // A label the server has never heard of is `other`, and its text is nowhere in a message or
    // in the line's broadcast.
    let marker = format!("LEAKMARKER{}", &Uuid::new_v4().simple().to_string()[..12]);
    let second = s.dispatched_spawn(None).await;
    let (status, acked) = s
        .ack(second, json!({ "ok": false, "errorLabel": marker }))
        .await;
    assert_eq!(status, 200, "{acked}");
    let lines = stop_notices(&s).await;
    assert_eq!(lines.len(), 2, "{lines:?}");
    let (body, root, _, props) = &lines[1];
    assert_eq!(props["reason"], "other");
    assert_eq!(
        *root, None,
        "a spawn that named no thread or message: the room itself"
    );
    assert_eq!(body, "맥에서 작업을 시작하지 못했어요");
    let leaked_messages: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 \
            AND (body LIKE '%' || $2 || '%' OR props::text LIKE '%' || $2 || '%')",
    )
    .bind(s.workspace)
    .bind(&marker)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(
        leaked_messages, 0,
        "the host's raw label is never stored in a line"
    );
    let leaked_lines: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 \
            AND payload::text LIKE '%work_session_notice%' \
            AND payload::text LIKE '%' || $2 || '%'",
    )
    .bind(s.workspace)
    .bind(&marker)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(leaked_lines, 0, "nor broadcast with the line");

    // A successful ack writes no line.
    let (session, _) = s.open_session().await;
    let _ = session;
    assert_eq!(stop_notices(&s).await.len(), 2);
}

/// #6743: the two refusals a new Mac meets most — a tool its work host was not set up to run and a
/// tool that would not start — each leave one line with a word and a sentence of their own, at the
/// place the owner called from and in the same voice as every refusal. A near miss of either label
/// is still `other` with the plain sentence, the label's text is in no line, and a refusal that was
/// already settled is never written twice.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_tool_off_the_macs_list_and_a_tool_that_would_not_start_each_say_so() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    // (host label, closed word, words only that reason's sentence has — empty for `other`)
    let cases = [
        (
            "tool_not_allowlisted",
            "tool_not_allowed",
            "이 맥은 아직 이 도구를 돌리게 돼 있지 않아요",
        ),
        (
            "agent_start_failed",
            "start_failed",
            "도구를 띄우지 못했어요",
        ),
        ("tool_not_allowlisted_v2", "other", ""),
        ("Agent_Start_Failed", "other", ""),
        ("agent_start_failed:claude", "other", ""),
    ];
    for (index, (label, reason, says)) in cases.into_iter().enumerate() {
        let call = s
            .say(
                &s.access,
                s.channel,
                None,
                &format!("내 맥에서 빌드 봐 줘 ({index})"),
            )
            .await;
        let control = s.dispatched_spawn(Some(call)).await;
        let (status, acked) = s
            .ack(control, json!({ "ok": false, "errorLabel": label }))
            .await;
        assert_eq!(status, 200, "{label}: {acked}");

        let lines = stop_notices(&s).await;
        assert_eq!(lines.len(), index + 1, "{label}: one line each: {lines:?}");
        let (body, root, author, props) = &lines[index];
        assert_eq!(
            *root,
            Some(call),
            "{label}: under the message the owner called from"
        );
        assert_eq!(*author, s.person, "{label}");
        assert_eq!(props["code"], "spawn_refused", "{label}");
        assert_eq!(props["reason"], reason, "{label}");
        assert_eq!(props["control_id"], control.to_string(), "{label}");
        if says.is_empty() {
            assert_eq!(body, "맥에서 작업을 시작하지 못했어요", "{label}");
        } else {
            assert!(
                body.starts_with("맥에서 작업을 시작하지 못했어요 — ") && body.contains(says),
                "{label}: {body}"
            );
        }
        assert!(!body.contains(label), "{label}: {body}");
        assert!(
            !props.to_string().contains(&format!("\"{label}\"")),
            "{label}: {props}"
        );

        // The Mac answers the same control again: refused as settled, and no second line.
        let (status, again) = s
            .ack(control, json!({ "ok": false, "errorLabel": label }))
            .await;
        assert_eq!(status, 409, "{label}: {again}");
        assert_eq!(stop_notices(&s).await.len(), index + 1, "{label}");
    }
}

/// #5594 (ADR-0188 D8 「실패」, ADR-0220 P2 ④): the Mac ended a session with an error nobody asked
/// for — one line in its thread. A kill the owner asked for, a clean end and the owner's own end
/// are not failures.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_host_ended_session_with_an_error_tells_the_owner_but_a_kill_or_a_clean_end_does_not() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;

    let (failing, failing_root) = s.open_session().await;
    s.host_ends(failing, 1).await;
    let lines = stop_notices(&s).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    let (body, root, author, props) = &lines[0];
    assert_eq!(body, "작업이 오류로 끝났어요");
    assert_eq!(*root, Some(failing_root), "in the session's thread");
    assert_eq!(*author, s.person);
    assert_eq!(props["code"], "failed");
    assert_eq!(props["exit_code"], 1);
    assert_eq!(props["owner_member_id"], s.person.to_string());
    assert_eq!(props["session_id"], failing.to_string());
    // The end is idempotent: a repeated report writes nothing more.
    s.host_ends(failing, 1).await;
    assert_eq!(stop_notices(&s).await.len(), 1);

    // The owner pressed 멈추기 and the agent needed SIGKILL after the grace (137): the kill
    // row, not the code, is what says it was asked for.
    let (killed, _) = s.open_session().await;
    let (status, body) = s
        .post(
            &format!("/v1/workspaces/{}/work-sessions/{killed}/kill", s.workspace),
            &s.access,
            json!({}),
        )
        .await;
    assert!(
        status == 200 || status == 201 || status == 202,
        "{status}: {body}"
    );
    s.host_ends(killed, 137).await;

    // The desktop app quit: workd stops every session itself (SIGTERM → 143), no kill row.
    let (app_quit, _) = s.open_session().await;
    s.host_ends(app_quit, 143).await;

    // A clean end.
    let (clean, _) = s.open_session().await;
    s.host_ends(clean, 0).await;

    assert_eq!(
        stop_notices(&s).await.len(),
        1,
        "a requested stop, the host's own stop and a clean end are not failures"
    );
}

/// #6521 (Acceptance #2 · ADR-0198 증보 3 D8): a personal agent whose
/// classification is still `Pending` cannot start a personal-billed signed
/// spawn — returns 409 `classification_pending` with 0 `work_control`, 0
/// `human_control_nonce`, and 0 `audit_log` rows written. Flipping the same
/// agent to `Classified` + `Personal` lets the owner's signed spawn succeed
/// (positive control). Removing `pending_guard_allows` from
/// `personal_agent_ok_in_tx` turns this test red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_pending_classification_personal_agent_cannot_spawn_and_writes_zero_rows() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;

    let agent = s.agent(s.person, Some("claude_code")).await;
    // Reset to `pending` (legacy unclassified state) so the pending guard is exercised.
    sqlx::query(
        "UPDATE agent \
            SET classification = NULL, \
                classification_status = 'pending', \
                classification_source = NULL, \
                classification_pending_reason = 'missing_evidence', \
                classified_at = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.workspace)
    .bind(agent)
    .execute(&s.su)
    .await
    .expect("reset agent to pending");

    let before_controls = s.spawn_controls().await;
    let before_nonces = s.spent_nonces().await;
    let before_audits = s
        .count("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
        .await;

    let mut req = s.req();
    req.agent = Some(agent);
    let (status, body, _nonce) = s.spawn(&req).await;
    assert_eq!(
        status, 409,
        "pending personal agent must be refused: {body}"
    );
    assert_eq!(
        body["error"]["code"],
        json!(momo_agent::CODE_CLASSIFICATION_PENDING),
        "closed error code must name classification_pending: {body}"
    );
    assert_eq!(
        s.spawn_controls().await,
        before_controls,
        "0 work_control rows written on pending refusal"
    );
    assert_eq!(
        s.spent_nonces().await,
        before_nonces,
        "0 nonces spent on pending refusal"
    );
    assert_eq!(
        s.count("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .await,
        before_audits,
        "0 audit_log rows written on pending refusal"
    );

    // Positive control: once settled as Classified + Personal, the exact same
    // owner spawn succeeds and writes 1 work_control row.
    sqlx::query(
        "UPDATE agent \
            SET classification = 'personal', \
                classification_status = 'classified', \
                classification_source = 'legacy_personal_alias', \
                classification_pending_reason = NULL, \
                classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.workspace)
    .bind(agent)
    .execute(&s.su)
    .await
    .expect("classify personal agent");

    let (ok_status, ok_body, _ok_nonce) = s.spawn(&req).await;
    assert_eq!(
        ok_status, 201,
        "classified personal agent must be allowed to spawn: {ok_body}"
    );
    assert_eq!(
        s.spawn_controls().await,
        before_controls + 1,
        "positive control wrote 1 work_control row"
    );
}

// ---------------------------------------------------------------------------
// #8175 — what a message asked for goes with the message
// ---------------------------------------------------------------------------

impl Stage {
    /// A signed call from a message of its own: the message, the control and what was asked.
    async fn call_from_a_message(&self) -> (Uuid, Uuid, Req) {
        let mut req = self.req();
        let origin = self
            .say(&self.access, self.channel, None, &req.prompt)
            .await;
        req.origin = Some(origin);
        let (status, body, _) = self.spawn(&req).await;
        assert_eq!(status, 201, "{body}");
        let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
        (origin, control, req)
    }

    async fn delete_message(&self, message: Uuid) {
        let path = format!("/v1/workspaces/{}/messages/{message}", self.workspace);
        let (status, body) = self
            .call(reqwest::Method::DELETE, &path, &self.access, None)
            .await;
        assert_eq!(status, 200, "{body}");
    }

    /// The host opens the session `control` asks for.
    async fn host_opens(&self, control: Uuid, req: &Req) -> (u16, Value) {
        let path = format!("/v1/workspaces/{}/work-sessions", self.workspace);
        let session = json!({"channelId": self.channel, "hostId": self.host, "tool": req.tool,
                             "label": req.label, "controlId": control});
        self.host_request("POST", &path, Some(session)).await
    }

    /// The name of a work wherever it is kept: its session, its card, its workstream.
    async fn names(&self, session: Uuid) -> [String; 3] {
        let (session, card, goal) = sqlx::query_as(
            "SELECT s.label, card.props ->> 'label', w.goal FROM work_session s \
               JOIN message card ON card.id = s.root_message_id \
               JOIN workstream w ON w.id = s.workstream_id WHERE s.id = $1",
        )
        .bind(session)
        .fetch_one(&self.su)
        .await
        .expect("a session");
        [session, card, goal]
    }

    /// What the room was told after `message` was deleted that still has `words` in it.
    async fn told_after_the_delete(&self, message: Uuid, words: &str) -> Vec<Option<String>> {
        let deleted: i64 = sqlx::query_scalar(
            "SELECT max(id) FROM outbox WHERE workspace_id = $1 \
                AND payload #>> '{data,type}' = 'message.deleted' AND payload::text ILIKE '%' || $2 || '%'",
        )
        .bind(self.workspace)
        .bind(message.to_string())
        .fetch_one(&self.su)
        .await
        .expect("the delete was told");
        sqlx::query_scalar(
            "SELECT payload #>> '{data,type}' FROM outbox \
              WHERE workspace_id = $1 AND id > $2 AND payload::text LIKE '%' || $3 || '%' ORDER BY id",
        )
        .bind(self.workspace)
        .bind(deleted)
        .bind(words)
        .fetch_all(&self.su)
        .await
        .expect("what the room was told")
    }

    /// The host is gone and the session waits for somebody to take it up.
    async fn orphan(&self, session: Uuid) {
        sqlx::query("UPDATE work_session SET status = 'orphaned', idle_at = NULL WHERE id = $1")
            .bind(session)
            .execute(&self.su)
            .await
            .expect("an orphaned session");
    }

    async fn resume(&self, session: Uuid) -> (u16, String) {
        let path = format!("{}/resume", self.session_path(session));
        let onto = json!({"targetHostId": self.host});
        let (status, body) = self.post(&path, &self.access, onto).await;
        (status, body.to_string())
    }

    /// Until some other connection waits for a lock.
    async fn somebody_waits(&self) {
        for _ in 0..200 {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity \
                  WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&self.su)
            .await
            .expect("activity");
            if waiting > 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("nobody waits");
    }

    /// The status of a control, and what it asks for.
    async fn in_the_ledger(&self, control: Uuid) -> (String, Value) {
        sqlx::query_as("SELECT status, payload FROM work_control WHERE id = $1")
            .bind(control)
            .fetch_one(&self.su)
            .await
            .expect("a control")
    }
}

/// ADR-0241 D7 ④: the words of a call go with the message it was made from, and the ledger still says what happened. While
/// the host is at it they stay as they were signed, because the host checks the signature over them. They go when it is
/// done, and what the room is told about that does not say them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_call_leaves_the_ledger_with_its_message() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let plain = s.req();
    let asked = json!({"tool": plain.tool, "label": plain.label, "prompt": plain.prompt});
    let gone = json!({"tool": plain.tool, "label": "(deleted)", "prompt": "(deleted)"});
    let is = |status: &str, payload: &Value| (status.to_string(), payload.clone());

    // One is done before its message is deleted. The message of the other one stays.
    let (first, done, req) = s.call_from_a_message().await;
    s.host_runs(done, s.channel, &req).await;
    let (_, stays, _) = s.call_from_a_message().await;
    let refused = json!({"ok": false, "errorLabel": "host_busy"});
    let (status, body) = s.ack(stays, refused.clone()).await;
    assert_eq!(status, 200, "{body}");
    s.delete_message(first).await;
    assert_eq!(s.in_the_ledger(done).await, is("acked", &gone));
    assert_eq!(s.in_the_ledger(stays).await, is("failed", &asked));

    // The host has these two when their messages are deleted. One it has started and not answered yet, the other it refuses.
    let (second, starts, req) = s.call_from_a_message().await;
    let (third, refuses, _) = s.call_from_a_message().await;
    let (status, opened) = s.host_opens(starts, &req).await;
    assert_eq!(status, 201, "{opened}");
    s.delete_message(second).await;
    s.delete_message(third).await;
    let polled = s.poll().await;
    for control in [starts, refuses] {
        assert_eq!(s.in_the_ledger(control).await, is("dispatched", &asked));
        let sent = polled["workControls"].as_array().expect("controls").iter();
        let sent = sent.filter(|sent| sent["id"] == json!(control.to_string()));
        let sent: Vec<&Value> = sent.map(|sent| &sent["payload"]).collect();
        assert_eq!(sent, [&asked], "what was signed");
    }
    let started = json!({"ok": true, "sessionId": opened["workSession"]["id"]});
    let (status, body) = s.ack(starts, started).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = s.ack(refuses, refused).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(s.in_the_ledger(starts).await, is("acked", &gone));
    assert_eq!(s.in_the_ledger(refuses).await, is("failed", &gone));
    for control in [starts, refuses] {
        let told: Vec<Value> = sqlx::query_scalar(
            "SELECT payload #> '{data,payload,payload}' FROM outbox \
              WHERE workspace_id = $1 AND payload #>> '{data,type}' = 'work.control.acked' \
                AND payload #>> '{data,payload,control_id}' = $2",
        )
        .bind(s.workspace)
        .bind(control.to_string())
        .fetch_all(&s.su)
        .await
        .expect("what the room was told");
        assert_eq!(told, [json!({"tool": plain.tool, "label": "(deleted)"})]);
    }

    // The host never took this one, and by now it refuses what was signed: nobody has to check it any more.
    let (fourth, late, _) = s.call_from_a_message().await;
    sqlx::query(
        "UPDATE work_control SET human_issued_at_ms = human_issued_at_ms - 3600000, \
                human_expires_at_ms = human_expires_at_ms - 3600000 WHERE id = $1",
    )
    .bind(late)
    .execute(&s.su)
    .await
    .expect("an hour later");
    s.delete_message(fourth).await;
    assert_eq!(s.in_the_ledger(late).await, is("dispatched", &gone));

    // What was signed once and is sent again after its message is gone runs nothing.
    let mut req = s.req();
    let origin = s.say(&s.access, s.channel, None, &req.prompt).await;
    req.origin = Some(origin);
    let now = now_ms();
    let signer = s.phone_signer();
    let signature = s.sign_for(&signer, s.host, &req, Uuid::new_v4(), now, now + 300_000);
    let statement = Stage::body(&req, signature);
    let (status, body) = s.post(&s.spawns_path(), &s.access, statement.clone()).await;
    assert_eq!(status, 201, "{body}");
    let control = Uuid::parse_str(body["workControl"]["id"].as_str().unwrap()).unwrap();
    let refused = json!({"ok": false, "errorLabel": "host_busy"});
    let (status, body) = s.ack(control, refused).await;
    assert_eq!(status, 200, "{body}");
    s.delete_message(origin).await;
    let controls = s.spawn_controls().await;
    let (status, body) = s.post(&s.spawns_path(), &s.access, statement).await;
    assert_eq!((status, code(&body)), (409, Some("spawn_nonce_reused")));
    assert_eq!(s.spawn_controls().await, controls);
}

/// The same for a message that was deleted earlier: the ledger loses the words the host is done with, and keeps the ones it
/// still has to check.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_call_that_was_deleted_earlier_leaves_the_ledger_too() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let (first, done, _) = s.call_from_a_message().await;
    let (second, going, _) = s.call_from_a_message().await;
    let refused = json!({"ok": false, "errorLabel": "host_busy"});
    let (status, body) = s.ack(done, refused.clone()).await;
    assert_eq!(status, 200, "{body}");
    sqlx::query(
        "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() WHERE id = ANY($1)",
    )
    .bind([first, second].as_slice())
    .execute(&s.su)
    .await
    .expect("deleted earlier");
    let app = momo_app_pool().await;
    let plain = s.req();
    let asked = json!({"tool": plain.tool, "label": plain.label, "prompt": plain.prompt});
    let gone = json!({"tool": plain.tool, "label": "(deleted)", "prompt": "(deleted)"});
    let is = |status: &str, payload: &Value| (status.to_string(), payload.clone());
    for finished in [1, 0] {
        let pass = backfill_once(&app, &[s.workspace], true).await;
        let expected = Backfill {
            deleted: 2,
            finished,
            failed: 0,
        };
        assert_eq!(pass.expect("a pass"), Some(expected));
        assert_eq!(s.in_the_ledger(done).await, is("failed", &gone));
        assert_eq!(s.in_the_ledger(going).await, is("dispatched", &asked));
    }
    let (status, body) = s.ack(going, refused).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(s.in_the_ledger(going).await, is("failed", &gone));
}

const FIXED_NAME: &str = momo_t3::session_name::NAME_PLACEHOLDER;

/// ADR-0241 D7 ④: what was asked for and has not started does not start once its message is deleted. The host is told so when
/// it wants to open the session, the ledger loses the words when it answers, and the room gets nothing new.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_call_whose_message_is_gone_starts_nothing() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let (origin, control, req) = s.call_from_a_message().await;
    s.delete_message(origin).await;
    let messages = s.message_path().await.1;

    let (status, body) = s.host_opens(control, &req).await;
    assert_eq!(status, 409, "{body}");
    let refusal = "spawn control is not dispatchable by this host";
    assert!(body.to_string().contains(refusal), "{body}");
    let not_started = json!({"ok": false, "errorLabel": "session_create_failed"});
    let (status, body) = s.ack(control, not_started).await;
    assert_eq!(status, 200, "{body}");

    let gone = json!({"tool": req.tool, "label": "(deleted)", "prompt": "(deleted)"});
    assert_eq!(s.in_the_ledger(control).await, ("failed".into(), gone));
    let sessions = "SELECT count(*) FROM work_session WHERE workspace_id = $1";
    assert_eq!(s.count(sessions).await, 0);
    assert_eq!(
        s.message_path().await.1,
        messages,
        "nothing new in the room"
    );
    let told = s.told_after_the_delete(origin, req.label).await;
    assert_eq!(told, Vec::<Option<String>>::new());

    // A call whose message is there starts as before.
    let (_, control, req) = s.call_from_a_message().await;
    s.host_runs(control, s.channel, &req).await;
}

/// The work goes on when its message is deleted. When it ends it has the fixed name, in every place the name is kept and in
/// what the room is told.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_work_that_goes_on_ends_without_the_name_its_deleted_message_gave_it() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let (origin, control, req) = s.call_from_a_message().await;
    let session = s.host_runs(control, s.channel, &req).await;
    let (_, other, _) = s.call_from_a_message().await;
    let other = s.host_runs(other, s.channel, &req).await;
    s.delete_message(origin).await;
    assert_eq!(s.names(session).await, [req.label; 3], "it goes on");
    s.host_reports(session, s.channel).await;

    let (status, body) = s
        .host_request(
            "PATCH",
            &s.session_path(session),
            Some(json!({"status": "ended", "exitCode": 0})),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["workSession"]["label"], FIXED_NAME);
    assert_eq!(s.names(session).await, [FIXED_NAME; 3]);
    let told = s.told_after_the_delete(origin, req.label).await;
    assert_eq!(told, Vec::<Option<String>>::new());

    // The work of a message that is still there keeps its name.
    s.host_ends(other, 0).await;
    assert_eq!(s.names(other).await, [req.label; 3]);
}

/// A work that is over loses its name together with its message. One that waits for a resume is over too: nobody takes it up
/// any more, and the refusal is the one for a session that cannot be taken up.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_work_that_is_over_loses_its_name_with_its_message_and_is_not_taken_up() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let refusal = "only an orphaned work session can resume";
    for orphaned in [false, true] {
        let (origin, control, req) = s.call_from_a_message().await;
        let session = s.host_runs(control, s.channel, &req).await;
        if orphaned {
            s.orphan(session).await;
            // As far as the host it would go to: the session itself can be taken up.
            let (status, body) = s.resume(session).await;
            assert!(status == 409 && !body.contains(refusal), "{status} {body}");
        } else {
            s.host_ends(session, 0).await;
        }
        assert_eq!(s.names(session).await, [req.label; 3]);
        s.delete_message(origin).await;
        assert_eq!(s.names(session).await, [FIXED_NAME; 3]);
        let told = s.told_after_the_delete(origin, req.label).await;
        assert_eq!(told, Vec::<Option<String>>::new());
        let (status, body) = s.resume(session).await;
        assert!(status == 409 && body.contains(refusal), "{status} {body}");
    }
}

/// One work over two sessions: the first gave its place to the second, which is still going. The name goes when the second
/// ends, from both, and from what asked the host for the second: if the host answers that after the message is gone, what
/// the room is told about the answer does not have the name either.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_work_that_was_taken_up_loses_its_name_when_the_last_session_ends() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let app = momo_app_pool().await;
    let (ws, person, host) = (s.workspace, s.person, s.host);
    for answers_first in [true, false] {
        let (origin, control, req) = s.call_from_a_message().await;
        let first = s.host_runs(control, s.channel, &req).await;
        s.orphan(first).await;
        let (second, asked) = (Uuid::new_v4(), Uuid::new_v4());
        momo_db::with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                let source = momo_t3::lock_work_session_detail_in_tx(conn, ws, first).await;
                let (source, _) = source.expect("read").expect("the first session");
                momo_t3::create_resumed_work_session_in_tx(conn, ws, second, &source, person, host)
                    .await
                    .expect("the second session");
                momo_t3::mark_work_session_resumed_in_tx(conn, ws, first)
                    .await
                    .expect("resumed");
                sqlx::query(
                    "INSERT INTO work_control (id, workspace_id, channel_id, requester_member_id, \
                       target_host_id, session_id, kind, payload, status) \
                     SELECT $1, workspace_id, channel_id, member_id, host_id, id, 'spawn', \
                            jsonb_build_object('tool', tool, 'label', label), 'dispatched' \
                       FROM work_session WHERE id = $2",
                )
                .bind(asked)
                .bind(second)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .expect("the work was taken up");

        let answer = async || {
            let started = json!({"ok": true, "sessionId": second});
            let (status, body) = s.ack(asked, started).await;
            assert_eq!(status, 200, "{body}");
        };
        let named = json!({"tool": req.tool, "label": req.label});
        let gone = json!({"tool": req.tool, "label": "(deleted)"});
        if answers_first {
            answer().await;
            s.delete_message(origin).await;
            assert_eq!(s.in_the_ledger(asked).await, ("acked".into(), named));
        } else {
            s.delete_message(origin).await;
            answer().await;
            assert_eq!(s.in_the_ledger(asked).await, ("acked".into(), gone.clone()));
        }
        for session in [first, second] {
            assert_eq!(s.names(session).await, [req.label; 3], "it goes on");
        }
        s.host_ends(second, 0).await;
        for session in [first, second] {
            assert_eq!(s.names(session).await, [FIXED_NAME; 3]);
        }
        assert_eq!(s.in_the_ledger(asked).await, ("acked".into(), gone));
        let told = s.told_after_the_delete(origin, req.label).await;
        assert_eq!(told, Vec::<Option<String>>::new());
    }
}

/// A delete, and a host that opens or ends the session at the same moment: whichever comes second sees what the first did.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_delete_and_a_host_that_meet_do_not_leave_the_name_to_each_other() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let app = momo_app_pool().await;
    let begin = async || {
        let mut tx = app.begin().await.expect("a transaction");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(s.workspace.to_string())
            .execute(&mut *tx)
            .await
            .expect("the workspace");
        tx
    };
    // What a delete does about a call, not committed yet.
    let deleting = async |message: Uuid| {
        let mut tx = begin().await;
        momo_t3::work_control::forget_words_of_message_in_tx(&mut tx, s.workspace, message)
            .await
            .expect("the words");
        momo_t3::session_name::forget_names_of_message_in_tx(&mut tx, s.workspace, message)
            .await
            .expect("the name");
        sqlx::query(
            "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() WHERE id = $1",
        )
        .bind(message)
        .execute(&mut *tx)
        .await
        .expect("the message");
        tx
    };

    let (origin, control, req) = s.call_from_a_message().await;
    let tx = deleting(origin).await;
    let ((status, body), ()) = tokio::join!(s.host_opens(control, &req), async {
        s.somebody_waits().await;
        tx.commit().await.expect("deleted");
    });
    assert_eq!(status, 409, "{body}");

    let (origin, control, req) = s.call_from_a_message().await;
    let session = s.host_runs(control, s.channel, &req).await;
    let tx = deleting(origin).await;
    tokio::join!(s.host_ends(session, 0), async {
        s.somebody_waits().await;
        tx.commit().await.expect("deleted");
    });
    assert_eq!(s.names(session).await, [FIXED_NAME; 3]);

    let (origin, control, req) = s.call_from_a_message().await;
    let session = s.host_runs(control, s.channel, &req).await;
    let mut tx = begin().await;
    momo_t3::end_work_session_in_tx(&mut tx, s.workspace, session, None)
        .await
        .expect("end")
        .expect("ended");
    tokio::join!(s.delete_message(origin), async {
        s.somebody_waits().await;
        tx.commit().await.expect("ended");
    });
    assert_eq!(s.names(session).await, [FIXED_NAME; 3]);
}

/// The same for a message that was deleted earlier: the work that is over loses its name, the one that goes on keeps it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_work_whose_message_was_deleted_earlier_loses_its_name_too() {
    let _lock = test_lock().await;
    let s = stage(true).await;
    s.host_online(s.host, true).await;
    let (first, control, req) = s.call_from_a_message().await;
    let over = s.host_runs(control, s.channel, &req).await;
    s.host_ends(over, 0).await;
    let (second, control, _) = s.call_from_a_message().await;
    let going = s.host_runs(control, s.channel, &req).await;
    sqlx::query(
        "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() WHERE id = ANY($1)",
    )
    .bind([first, second].as_slice())
    .execute(&s.su)
    .await
    .expect("deleted earlier");
    // The words that were asked for are gone already. What is left is the name.
    sqlx::query(
        "UPDATE work_control SET payload = payload || '{\"label\": \"(deleted)\", \"prompt\": \"(deleted)\"}' \
          WHERE workspace_id = $1",
    )
    .bind(s.workspace)
    .execute(&s.su)
    .await
    .expect("an earlier pass");
    let app = momo_app_pool().await;
    for finished in [1, 0] {
        let pass = backfill_once(&app, &[s.workspace], true).await;
        let expected = Backfill {
            deleted: 2,
            finished,
            failed: 0,
        };
        assert_eq!(pass.expect("a pass"), Some(expected));
        assert_eq!(s.names(over).await, [FIXED_NAME; 3]);
        assert_eq!(s.names(going).await, [req.label; 3]);
    }
}

#[path = "common/ai_consent.rs"]
mod ai_consent;

/// ADR-0251 5절: 내 기기에 맡기기 직전에 다시 확인해요. 거절하면 인계도 서명 번호도 남지 않아요.
/// Falsified by: `device_in_tx` taken out of `spawn_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_task_for_my_mac_waits_for_consent() {
    let _lock = test_lock().await;
    let mut s = stage(true).await;
    let pool = momo_app_pool().await;
    let state = AppState::new(
        pool.clone(),
        TEST_JWT_SECRET.to_string(),
        RealtimeAdvert::SameOrigin,
    )
    .with_device_keys(settings(true))
    .with_ai_consent(ai_consent::switched_on(&pool).await);
    s.base = serve_state(state).await;
    s.host_online(s.host, true).await;
    let agent = s.agent(s.person, Some("claude_code")).await;
    sqlx::query("INSERT INTO workspace_membership (workspace_id,member_id,role) VALUES ($1,$2,'member') ON CONFLICT DO NOTHING")
        .bind(s.workspace)
        .bind(agent)
        .execute(&s.su)
        .await
        .expect("the alias is in the workspace");

    // 별칭이 있으면 그 연결에, 없으면 기기에 따로 물어요.
    let named = format!("connection:{agent}");
    let device = Uuid::new_v5(&s.workspace, s.host.as_bytes());
    let device = format!("connection:{device}");
    let consents = format!("/v1/workspaces/{}/members/me/ai-consents", s.workspace);
    for (agent, key) in [(Some(agent), named), (None, device)] {
        let mut req = s.req();
        req.agent = agent;
        let before = (
            s.spawn_controls().await,
            s.spent_nonces().await,
            s.message_path().await,
        );
        let (nonce, issued) = (Uuid::new_v4(), now_ms());
        let signature = s.sign_for(
            &s.phone_signer(),
            s.host,
            &req,
            nonce,
            issued,
            issued + 5 * 60_000,
        );
        let body = Stage::body(&req, signature);
        let refused = s.post(&s.spawns_path(), &s.access, body.clone()).await;
        assert_eq!(refused, (409, ai_consent::refusal(&[&key])));
        let after = (
            s.spawn_controls().await,
            s.spent_nonces().await,
            s.message_path().await,
        );
        assert_eq!(after, before);

        // 받은 열쇠에 그대로 답할 수 있고, 같은 서명으로 다시 보내면 돼요.
        let choice = json!({"key": key, "noticeVersion": 1, "allowed": true, "expectedAt": null});
        let answers = json!({"surface": "composer", "locale": "ko", "choices": [choice]});
        let (status, saved) = s
            .call(reqwest::Method::PUT, &consents, &s.access, Some(answers))
            .await;
        assert_eq!(status, 200, "{saved}");
        let (status, spawned) = s.post(&s.spawns_path(), &s.access, body).await;
        assert_eq!(status, 201, "{spawned}");
        assert_eq!(s.spawn_controls().await, before.0 + 1);
    }
}
