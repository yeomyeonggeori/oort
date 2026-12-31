//! Work-host registry (ADR-0125 D1/D8) — Swift `WorkHostRoutes.swift` parity.
//!
//! ```text
//! POST   /v1/workspaces/{ws}/work-hosts                      (bearer, human)
//! GET    /v1/workspaces/{ws}/work-hosts                      (bearer, human)
//! DELETE /v1/workspaces/{ws}/work-hosts/{host}               (bearer, human)
//! POST   /v1/workspaces/{ws}/work-hosts/{host}/heartbeat     (PUBLIC, signed)
//! ```
//!
//! ## Measured: registration is direct, not a token exchange
//!
//! The packet asked which of the two this route is. It is **direct**: the caller
//! supplies the Ed25519 public key its host generated and the server stores it
//! (`register` :143-154). The one-shot *bootstrap token* flow is a different
//! surface entirely — `CloudProvisionerRoutes.enroll` mints the token and
//! `.../work-hosts/cloud/register` spends it (see [`super::cloud_hosts`]). Both
//! end at a `work_host` row; only the cloud path has a token.
//!
//! ## Measured: heartbeat sits OUTSIDE the auth middleware
//!
//! Swift mounts it via `addPublic` (:116-118) while every other host route goes
//! through `addProtected` (:94-110), and the handler resolves no principal: a
//! daemon holds no bearer token, only its signing key. The route is mounted here
//! the same way — outside [`crate::auth::require_principal`] — and authenticates
//! inside the handler, exactly like `terminal_attach::validate`.
//!
//! ## ADR-0188 R0.1: the scope is not the registrant's free choice
//!
//! Every ADR-0188 R0 defence — the owner as sole decider, an agent's `kill`
//! only, no standing auto-approval, no shell — keys on `scope = 'member'` (「원격
//! host = `scope='member'`인 모든 host」). A registration that let anybody
//! call their own laptop a team box would therefore switch R0 off from the
//! request body. So `register` refuses two shapes by name, before anything is
//! written (#2582):
//!
//! * `scope = "workspace"` from a member who is not a workspace owner/admin —
//!   403 `error.code: workspace_host_admin_required`. A team host is the
//!   workspace's to add, the same line BYOC enrolment already draws;
//! * `type = "app"` with any scope but `member` — 400 `error.code:
//!   app_host_member_scope_required`, from anybody. An `app` host is the desktop
//!   app on its owner's own machine (tier `local`): a remote host whatever it
//!   calls itself. Refused rather than quietly rewritten, so the scope a client
//!   sent is never silently not the scope it got.
//!
//! Registration only: a row written before this rule keeps the scope it has
//! (an owner or admin can revoke it).
//!
//! ## ADR-0188 D7 (R0): the heartbeat is a v2 signed request
//!
//! It used to sign its own v1 payload, `momo.work_host.heartbeat.v1\n{ws}\n
//! {host}\n{sentAtMs}`, with no request id: freshness was the ±5 minute skew
//! window and nothing else, so one captured heartbeat could be re-sent for five
//! minutes and keep a dead host looking alive — long enough for a phone to hand
//! work to a laptop that is gone. It is now an ordinary signed host request
//! ([`crate::work_host_auth`]): `momo.work_host.request.v2` over method, raw
//! path, workspace, host, clock, **body digest** and a **request id consumed
//! exactly once**, with no query string. v1 is not accepted: a request without
//! the `MomoHost` headers never reaches a verifier. Every failure is still the
//! same 401 sentence as every other signed request.
//!
//! ## The signed poll (#1114)
//!
//! `GET .../{host}/pending-controls` (:97-100) is a **work-host-signed** route:
//! Swift's handler begins `guard principal.kind == .workHost`. B2.2 left it out
//! because `auth.rs` had no `MomoHost` branch; it has one now, so the route is
//! mounted on the same protected router as its Swift twin and reads its
//! principal the ordinary way. Its whole authorization is that the signature
//! verified (`work_host_auth`) and that the path names **that** host in **that**
//! workspace — a host may poll only its own queue.
//!
//! ## ADR-0188 D2: the owner's devices hear about it (#2778)
//!
//! 「host 등록 사실은 소유자의 모든 기기에 알린다」. A registration, and a revoke
//! that actually revokes (the first one), writes one `broadcast` outbox row in
//! the **same transaction** as the row change, published on the owner's
//! user-limited channel `user:work-host#<OWNER>` ([`work_host_notice_channel`]).
//! Every device the owner is signed in to can subscribe to it (the realtime
//! token's `sub` is that member), and nobody else can (`allow_user_limited_
//! channels`). A host the owner did not add — a stolen token registering a
//! stranger's box — is therefore announced on the owner's own screens, not
//! only in a list they would have to go and read. The payload names the host
//! and who acted; never its public key.
//!
//! ## ADR-0146 개정 D-8: a member-scoped registration is signed (#3022)
//!
//! A stolen refresh token could otherwise register a stranger's box as the
//! victim's host. So a member-scoped registration may carry `registration`:
//! the member's **root device key** (a live, unendorsed `macos` key — D-6 ①)
//! signing `momo.human.control.v2` with `kind=host_register` over the host
//! public key, the host id candidate and the display name. The server rebuilds
//! the statement from its own instance id (`MOMO_INSTANCE_ID`) and the rows this
//! request writes, checks the ±5 min / 10 min window, verifies, and creates the
//! host **under the signed host id** — a replay collides with that row (409
//! `host_register_replayed`), which is the statement's single use until E3's
//! nonce ledger (095) exists.
//!
//! * A signature that is sent is always verified: a bad one is a 403
//!   `device_signature_invalid` / `device_key_revoked` / …, never ignored.
//! * A missing one is refused (403 `device_signature_required`) only when the
//!   instance set `MOMO_HOST_REGISTER_SIGNATURE_REQUIRED=true`. Default off —
//!   no desktop build signs yet (E5 #3025), and ADR-0146 D-11 / Q11 keeps the
//!   R2 switches closed until the R1 re-review PASS. Off, an unsigned
//!   registration is exactly today's.
//! * `registration` on a workspace-scoped host is a 400: the root key is a
//!   person's, and a team host is the workspace's.
//!
//! ## Still not served (deliberate, named)
//!
//! `GET .../{host}/live-sessions` (:101-104) and `POST .../{host}/reconcile`
//! (:105-108) are signed the same way and remain unported: they serve MOMO-656
//! restart reconciliation, which is a different goal with its own sweep
//! semantics (`host_lost_at`). `work_host_auth::is_allowed_signed_path` still
//! refuses both, so neither is an authenticated 404.

use std::collections::BTreeMap;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use std::collections::HashMap;

use axum::response::IntoResponse;
use axum::{Extension, Json};
use momo_auth::device_key::{
    list_revocation_letters_in_tx, verify_host_register_in_tx, HostRegisterProof,
    REFUSAL_DEVICE_SIGNATURE_REQUIRED,
};
use momo_auth::human_control::{consume_human_nonce_in_tx, db_now_ms, HumanControlRefusal};
use momo_auth::{
    active_workspace_role, insert_work_host, insert_work_host_with_id, list_work_host_folders,
    list_work_hosts, load_work_host, lock_work_host_ownership, mark_work_host_revoked,
    member_display_names, normalize_public_key_b64, replace_work_host_folders,
    touch_work_host_last_seen, NewWorkHost, Principal, WorkHostFolderRecord, WorkHostRecord,
};
use momo_db::{with_tenant_tx, DbError, PgConnection};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_t3::work_control::{
    REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED, REFUSAL_WORKSPACE_HOST_ADMIN_REQUIRED,
};
use momo_wire::payload::BroadcastPayload;
use momo_wire::{
    record_provenance, EntityRef, ProvenanceError, Signer, ENTITY_WORK_HOST_HEARTBEAT,
    ENTITY_WORK_HOST_REGISTER,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::dto::{
    AnnouncedFolder, DeviceRevocationDto, HeartbeatBody, HostRegisterSignature,
    PendingWorkControlsResponse, RegisterWorkHostRequest, WorkControlDto, WorkHostDto,
    WorkHostFolderDto, WorkHostListResponse, WorkHostResponse,
};
use crate::error::ApiError;
use crate::routes::device_keys::refusal_error;
use crate::routes::shared::{path_uuid, require_human, settle, tenant_tx, workspace_scope};
use crate::routes::work_controls::control_dto;
use crate::work_host_auth::{
    authenticate_signed_host_request, signed_request_unauthorized, MAX_SIGNED_BODY_BYTES,
};
use crate::AppState;

/// The rollback a heartbeat asks for when the provenance chokepoint refuses a
/// signature the authenticator accepted.
///
/// Unreachable while the two verifications agree (they check the same v2 bytes
/// under the same stored key), and it must stay unreachable. If it ever fires,
/// the liveness stamp written a statement earlier has to go too — an `Ok` would
/// commit it — so the transaction is failed with this sentinel and
/// [`heartbeat`] answers the ordinary signed-request 401 rather than a 500.
/// Namespaced and versioned so no genuine driver error can be mistaken for it.
const HEARTBEAT_PROVENANCE_REFUSED: &str = "momo.work_hosts.heartbeat_provenance_refused.v1";

/// 409: a signed host id that already names a host — a replayed statement.
pub const REFUSAL_HOST_REGISTER_REPLAYED: &str = "host_register_replayed";
/// 503: a signed registration on an instance with no `MOMO_INSTANCE_ID`.
pub const REFUSAL_INSTANCE_ID_UNCONFIGURED: &str = "instance_id_unconfigured";

/// Parse the wire signature half. Shape errors are 400s; whether it verifies
/// is decided in the transaction, against the stored root key.
fn host_register_proof(raw: HostRegisterSignature) -> Result<HostRegisterProof, ApiError> {
    let uuid = |value: &str, message: &'static str| {
        Uuid::parse_str(value).map_err(|_| ApiError::bad_request(message))
    };
    Ok(HostRegisterProof {
        device_key_id: uuid(
            &raw.device_key_id,
            "registration.deviceKeyId must be a UUID",
        )?,
        host_id: uuid(&raw.host_id, "registration.hostId must be a UUID")?,
        nonce: uuid(&raw.nonce, "registration.nonce must be a UUID")?,
        issued_at_ms: raw.issued_at_ms,
        expires_at_ms: raw.expires_at_ms,
        signature_b64: raw.signature,
    })
}

pub(crate) fn validated_scope(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_lowercase();
    if value == "member" || value == "workspace" {
        Ok(value)
    } else {
        Err(ApiError::bad_request("scope must be member or workspace"))
    }
}

pub(crate) fn validated_type(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_lowercase();
    if ["app", "workd", "cloud"].contains(&value.as_str()) {
        Ok(value)
    } else {
        Err(ApiError::bad_request("type must be app, workd, or cloud"))
    }
}

/// ADR-0188 R0.1 — an `app` host is always a remote host: it registers
/// member-scoped or not at all (see the module docs). Pure, so it is judged with
/// the other shape checks, before any row is read.
pub(crate) fn validated_scope_for_type(scope: &str, host_type: &str) -> Result<(), ApiError> {
    if host_type == "app" && scope != "member" {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED,
            "an app work host is its owner's own machine and registers member-scoped",
        ));
    }
    Ok(())
}

pub(crate) fn validated_display_name(raw: &str) -> Result<String, ApiError> {
    let value = raw.trim().to_string();
    let length = value.chars().count();
    if (1..=80).contains(&length) {
        Ok(value)
    } else {
        Err(ApiError::bad_request(
            "displayName must contain 1...80 characters",
        ))
    }
}

pub(crate) fn validated_public_key(raw: &str) -> Result<String, ApiError> {
    normalize_public_key_b64(raw).ok_or_else(|| {
        ApiError::bad_request("publicKey must be a 32-byte Ed25519 raw key in base64")
    })
}

/// Reserved for the signed heartbeat, never a registration claim (#8091).
const CODEX_LOGIN: &str = "codex_login";

/// Boolean availability flags only, at most 64, with conservative keys
/// (Swift `validatedCapabilities`, :564-579).
///
/// Serialized from a `BTreeMap`, so the stored JSON has sorted keys exactly like
/// Swift's `.sortedKeys` — two servers writing the same capability set produce
/// the same bytes.
pub(crate) fn validated_capabilities(
    raw: Option<&BTreeMap<String, bool>>,
) -> Result<String, ApiError> {
    let empty = BTreeMap::new();
    let capabilities = raw.unwrap_or(&empty);
    if capabilities.contains_key(CODEX_LOGIN) {
        return Err(ApiError::bad_request(
            "codex_login is reserved for heartbeats",
        ));
    }
    if capabilities.len() > 64 {
        return Err(ApiError::bad_request(
            "capabilities accepts at most 64 boolean flags",
        ));
    }
    for key in capabilities.keys() {
        let length = key.chars().count();
        let valid = (1..=64).contains(&length)
            && key.chars().all(|character| {
                character.is_ascii()
                    && (character.is_ascii_alphanumeric() || ".-_".contains(character))
            });
        if !valid {
            return Err(ApiError::bad_request(
                "capability keys must be 1...64 ASCII letters, digits, dot, underscore, or dash",
            ));
        }
    }
    Ok(serde_json::to_string(capabilities).unwrap_or_else(|_| "{}".to_string()))
}

/// `WorkHostRecord` → wire DTO. A capabilities column that does not parse is a
/// 500 with Swift's wording (:714-721), never a silently emptied object.
pub(crate) fn work_host_dto(record: WorkHostRecord) -> Result<WorkHostDto, ApiError> {
    host_dto(record, None)
}

/// A signed host request has no member viewer. Even a workspace-scoped host's
/// ordinary capabilities can be public while its login bit is private.
fn host_dto(record: WorkHostRecord, viewer: Option<Uuid>) -> Result<WorkHostDto, ApiError> {
    let mut capabilities: Value = serde_json::from_str(&record.capabilities_json)
        .map_err(|_| ApiError::internal("work_hosts.decode", "work host JSON decoding failed"))?;
    if viewer != Some(record.owner_member_id) || record.revoked_at_ms.is_some() || !record.online {
        if let Some(flags) = capabilities.as_object_mut() {
            flags.remove(CODEX_LOGIN);
        }
    }
    Ok(WorkHostDto {
        id: record.id.to_string(),
        workspace_id: record.workspace_id.to_string(),
        scope: record.scope,
        owner_member_id: record.owner_member_id.to_string(),
        host_type: record.host_type,
        display_name: record.display_name,
        public_key: Some(record.public_key),
        capabilities: Some(capabilities),
        last_seen_at_ms: record.last_seen_at_ms,
        revoked_at_ms: record.revoked_at_ms,
        created_at_ms: record.created_at_ms,
        online: record.online,
        folders: None,
        default_folder_id: None,
    })
}

/// At most this many folders per host announcement (#3590).
pub(crate) const MAX_ANNOUNCED_FOLDERS: usize = 32;

/// Judge a host's folder announcement before it is stored (#3590, ADR-0188 D6).
///
/// The id is an opaque token from a closed alphabet and the name may not carry a
/// path separator or a control character: a host that announces
/// `/Users/x/project` as the name is refused here (and, if this check were ever
/// bypassed, by `work_host_folder_name_ck`). At most one `question` folder, no
/// duplicate ids, at most [`MAX_ANNOUNCED_FOLDERS`]. The error names the field,
/// never echoes the value, so a path a host sent cannot reach a log through it.
pub(crate) fn validated_announced_folders(
    raw: Vec<AnnouncedFolder>,
) -> Result<Vec<WorkHostFolderRecord>, ApiError> {
    if raw.len() > MAX_ANNOUNCED_FOLDERS {
        return Err(ApiError::bad_request("folders accepts at most 32 entries"));
    }
    let mut seen = std::collections::HashSet::new();
    let mut questions = 0;
    let mut out = Vec::with_capacity(raw.len());
    for folder in raw {
        let id_ok = (1..=64).contains(&folder.id.len())
            && folder
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !id_ok {
            return Err(ApiError::bad_request(
                "folder id must be 1...64 ASCII letters, digits, underscore, or dash",
            ));
        }
        if !seen.insert(folder.id.clone()) {
            return Err(ApiError::bad_request("folder ids must be unique"));
        }
        let name = folder.display_name.trim().to_string();
        let name_len = name.chars().count();
        if !(1..=80).contains(&name_len)
            || name
                .chars()
                .any(momo_wire::folder_name::is_forbidden_name_char)
        {
            return Err(ApiError::bad_request(
                "folder displayName must be 1...80 characters without a path separator or invisible character",
            ));
        }
        match folder.kind.as_str() {
            "project" => {}
            "question" => questions += 1,
            _ => {
                return Err(ApiError::bad_request(
                    "folder kind must be project or question",
                ))
            }
        }
        out.push(WorkHostFolderRecord {
            folder_id: folder.id,
            display_name: name,
            kind: folder.kind,
        });
    }
    if questions > 1 {
        return Err(ApiError::bad_request(
            "a host has at most one question folder",
        ));
    }
    Ok(out)
}

/// `data.type` of the owner notice for a new host.
pub const WORK_HOST_REGISTERED: &str = "work_host.registered";
/// `data.type` of the owner notice for a revoked host.
pub const WORK_HOST_REVOKED: &str = "work_host.revoked";

/// The owner's user-limited channel for host notices (ADR-0188 D2). Uppercase
/// member id, like `read_state_channel`, because the realtime token's `sub` is.
pub fn work_host_notice_channel(owner_member_id: Uuid) -> String {
    format!(
        "user:work-host#{}",
        owner_member_id.to_string().to_uppercase()
    )
}

/// The `outbox.payload` of one owner notice. No public key, no capabilities.
pub fn work_host_notice_payload(
    record: &WorkHostRecord,
    event: &str,
    actor_member_id: Uuid,
    timestamp_ms: i64,
) -> Value {
    let channel = work_host_notice_channel(record.owner_member_id);
    let data = json!({
        "type": event,
        "v": 1,
        "ts": timestamp_ms,
        "payload": {
            "workspace_id": record.workspace_id.to_string(),
            "host_id": record.id.to_string(),
            "display_name": record.display_name,
            "host_type": record.host_type,
            "scope": record.scope,
            "actor_member_id": actor_member_id.to_string(),
        },
    });
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!("{channel}:{}:{event}", record.id)),
        channel,
        data,
        version: None,
    };
    serde_json::to_value(envelope).expect("work host notice serializes")
}

/// One broadcast row on the owner's channel, on the caller's transaction.
async fn emit_work_host_notice(
    conn: &mut PgConnection,
    record: &WorkHostRecord,
    event: &str,
    actor_member_id: Uuid,
) -> Result<(), DbError> {
    let payload = work_host_notice_payload(
        record,
        event,
        actor_member_id,
        chrono::Utc::now().timestamp_millis(),
    );
    emit_outbox(
        &mut *conn,
        record.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(record.owner_member_id),
    )
    .await?;
    Ok(())
}

/// `POST /v1/workspaces/{ws}/work-hosts` → 201 (Swift `register`, :120-188),
/// narrowed by ADR-0188 R0.1: a workspace-scoped host needs a workspace
/// owner/admin, and an `app` host is member-scoped (module docs).
pub async fn register(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<RegisterWorkHostRequest>,
) -> Result<impl IntoResponse, ApiError> {
    require_human(&principal, "work host management requires a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;

    let scope = validated_scope(&request.scope)?;
    let host_type = validated_type(&request.host_type)?;
    validated_scope_for_type(&scope, &host_type)?;
    let new = NewWorkHost {
        scope,
        owner_member_id: principal.member_id,
        host_type,
        display_name: validated_display_name(&request.display_name)?,
        public_key: validated_public_key(&request.public_key)?,
        capabilities_json: validated_capabilities(request.capabilities.as_ref())?,
        seen_now: false,
    };

    let proof = match request.registration {
        Some(signature) => {
            if new.scope != "member" {
                return Err(ApiError::bad_request(
                    "registration signs a member-scoped host; a workspace host takes none",
                ));
            }
            Some(host_register_proof(signature)?)
        }
        None => None,
    };
    if proof.is_none()
        && new.scope == "member"
        && state.device_keys.host_register_signature_required
    {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            REFUSAL_DEVICE_SIGNATURE_REQUIRED,
            "a member-scoped work host needs its root device key's host_register signature",
        ));
    }
    let instance_id = state.device_keys.instance_id.clone();
    if proof.is_some() && instance_id.is_none() {
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            REFUSAL_INSTANCE_ID_UNCONFIGURED,
            "this instance has no MOMO_INSTANCE_ID, so no signed registration can verify",
        ));
    }

    let member_id = principal.member_id;
    let outcome = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            // Membership is checked inside the same transaction as the insert
            // (Swift :138-142): a member removed mid-flight cannot register.
            // So is the role, for the same reason — an admin demoted mid-flight
            // cannot add a team host on the strength of the role they had.
            let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                return Ok(Err(ApiError::forbidden("not an active workspace member")));
            };
            if new.scope == "workspace" && !role.is_admin() {
                return Ok(Err(ApiError::coded(
                    StatusCode::FORBIDDEN,
                    REFUSAL_WORKSPACE_HOST_ADMIN_REQUIRED,
                    "a workspace-scoped work host requires a workspace owner or admin",
                )));
            }
            let host_id = match &proof {
                None => insert_work_host(conn, workspace_id, &new).await?,
                Some(proof) => {
                    // The database clock, inside the transaction: the one the
                    // nonce prune uses too (#3023 review L3).
                    let now_ms = db_now_ms(conn).await?;
                    // The root is share-locked by the verification, so a session
                    // end cannot revoke it between this check and the insert.
                    let verified = verify_host_register_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        instance_id.as_deref().unwrap_or_default(),
                        proof,
                        &new.public_key,
                        &new.display_name,
                        now_ms,
                    )
                    .await?;
                    let verified = match verified {
                        Ok(verified) => verified,
                        Err(refusal) => return Ok(Err(refusal_error(refusal))),
                    };
                    let replayed = || {
                        ApiError::coded(
                            StatusCode::CONFLICT,
                            REFUSAL_HOST_REGISTER_REPLAYED,
                            "a host with this signed id already exists",
                        )
                    };
                    // A replay of the same statement names the host it made:
                    // answered as such before the nonce is looked at.
                    if work_host_id_taken(conn, proof.host_id).await? {
                        return Ok(Err(replayed()));
                    }
                    // #3023 (D-9): the statement's nonce, once — the same
                    // ledger every signed instruction spends from.
                    if !consume_human_nonce_in_tx(
                        conn,
                        workspace_id,
                        proof.nonce,
                        proof.device_key_id,
                        "host_register",
                        proof.expires_at_ms,
                    )
                    .await?
                    {
                        return Ok(Err(crate::human_control::refusal_error(
                            HumanControlRefusal::NonceReplayed,
                        )));
                    }
                    let Some(host_id) =
                        insert_work_host_with_id(conn, workspace_id, proof.host_id, &new).await?
                    else {
                        return Ok(Err(replayed()));
                    };
                    // #3022 handoff ①: the root's statement is the person's
                    // provenance of this registration, in the same commit.
                    crate::human_control::record_signed_statement_in_tx(
                        conn,
                        workspace_id,
                        &EntityRef::new(ENTITY_WORK_HOST_REGISTER, host_id),
                        member_id,
                        &verified.public_key_b64,
                        &momo_wire::provenance::signature_base64(&verified.signature),
                        &verified.signed_bytes,
                    )
                    .await?;
                    host_id
                }
            };
            let record = load_work_host(conn, host_id).await?;
            if let Some(record) = &record {
                emit_work_host_notice(conn, record, WORK_HOST_REGISTERED, member_id).await?;
            }
            Ok::<_, DbError>(Ok(record))
        })
    })
    .await
    .map_err(|error| ApiError::internal("work_hosts.register", error))?;

    let record = outcome?
        .ok_or_else(|| ApiError::internal("work_hosts.register", "work host reload failed"))?;
    Ok((
        StatusCode::CREATED,
        Json(WorkHostResponse {
            work_host: work_host_dto(record)?,
        }),
    ))
}

/// Whether a host row with this id exists in the transaction's workspace.
async fn work_host_id_taken(conn: &mut PgConnection, host_id: Uuid) -> Result<bool, DbError> {
    momo_db::sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM work_host WHERE id = $1)")
        .bind(host_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(DbError::from)
}

/// `GET /v1/workspaces/{ws}/work-hosts` (Swift `list`, :190-216).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkHostListResponse>, ApiError> {
    require_human(&principal, "work host management requires a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let (records, owner_names, folders) = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            if active_workspace_role(conn, workspace_id, member_id)
                .await?
                .is_none()
            {
                return Ok(None);
            }
            let hosts = list_work_hosts(conn).await?;
            let names = foreign_owner_names(conn, &hosts, member_id).await?;
            let folders = own_host_folders(conn, &hosts, member_id).await?;
            Ok::<_, DbError>(Some((hosts, names, folders)))
        })
    })
    .await
    .map_err(|error| ApiError::internal("work_hosts.list", error))?
    .ok_or_else(|| ApiError::forbidden("not an active workspace member"))?;

    Ok(Json(WorkHostListResponse {
        work_hosts: records
            .into_iter()
            .map(|record| dto_for_viewer(record, member_id, &owner_names, &folders))
            .collect::<Result<Vec<_>, _>>()?,
    }))
}

/// Somebody else's personal machine: `scope=member` and the viewer is not its owner.
fn is_foreign_member_host(record: &WorkHostRecord, viewer: Uuid) -> bool {
    record.scope == "member" && record.owner_member_id != viewer
}

/// Names of the owners of the hosts `viewer` does not own (one query, or none).
async fn foreign_owner_names(
    conn: &mut PgConnection,
    hosts: &[WorkHostRecord],
    viewer: Uuid,
) -> Result<HashMap<Uuid, String>, DbError> {
    let owners: Vec<Uuid> = hosts
        .iter()
        .filter(|host| is_foreign_member_host(host, viewer))
        .map(|host| host.owner_member_id)
        .collect();
    Ok(member_display_names(conn, &owners).await?)
}

/// The folders of the live hosts `viewer` owns (one query, or none). Only the
/// owner's own hosts are asked for: a folder of somebody else's host is never
/// loaded, so no later branch can leak it (#3590, ADR-0188 §8.8).
async fn own_host_folders(
    conn: &mut PgConnection,
    hosts: &[WorkHostRecord],
    viewer: Uuid,
) -> Result<HashMap<Uuid, Vec<WorkHostFolderRecord>>, DbError> {
    let owned: Vec<Uuid> = hosts
        .iter()
        .filter(|host| host.owner_member_id == viewer && host.revoked_at_ms.is_none())
        .map(|host| host.id)
        .collect();
    Ok(list_work_host_folders(conn, &owned).await?)
}

/// The one function every route that shows a host to a *person* goes through
/// (list and revoke). ADR-0188 §8.8 (#3583): somebody else's personal machine is
/// presence only. The chosen device name is replaced by a generic one built from
/// the owner's name (「○○의 맥」 for an `app`, 「○○의 호스트」 otherwise; 「팀원의 …」
/// when the owner is gone or unnamed), and the public key and capability flags
/// are withheld. The id, scope, type, owner, `online` and revocation stay, so the
/// observing surfaces (`hasOnlineWorkHost`, `showsOneWayNote`) and an admin's
/// revoke by id keep working.
pub(crate) fn dto_for_viewer(
    record: WorkHostRecord,
    viewer: Uuid,
    owner_names: &HashMap<Uuid, String>,
    folders: &HashMap<Uuid, Vec<WorkHostFolderRecord>>,
) -> Result<WorkHostDto, ApiError> {
    if !is_foreign_member_host(&record, viewer) {
        // #3590: folders go to the host's owner, on a live host, and to nobody
        // else — a teammate's or admin's view of a team host included.
        let own = record.owner_member_id == viewer && record.revoked_at_ms.is_none();
        let issued = if own { folders.get(&record.id) } else { None };
        let mut dto = host_dto(record, Some(viewer))?;
        if own {
            let list = issued.map(Vec::as_slice).unwrap_or_default();
            dto.default_folder_id = list
                .iter()
                .find(|folder| folder.kind == "question")
                .map(|folder| folder.folder_id.clone());
            dto.folders = Some(
                list.iter()
                    .map(|folder| WorkHostFolderDto {
                        id: folder.folder_id.clone(),
                        display_name: folder.display_name.clone(),
                        kind: folder.kind.clone(),
                    })
                    .collect(),
            );
        }
        return Ok(dto);
    }
    let owner_name = owner_names.get(&record.owner_member_id).cloned();
    let noun = if record.host_type == "app" {
        "맥"
    } else {
        "호스트"
    };
    let mut dto = work_host_dto(record)?;
    dto.display_name = match owner_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => format!("{name}의 {noun}"),
        _ => format!("팀원의 {noun}"),
    };
    dto.public_key = None;
    dto.capabilities = None;
    // #3590: somebody else's personal machine is presence only — no folders,
    // no default, whoever asks (an admin included).
    dto.folders = None;
    dto.default_folder_id = None;
    Ok(dto)
}

/// `GET /v1/workspaces/{ws}/work-hosts/{host}/pending-controls` (Swift
/// `pendingControls`, :280-322) — the daemon's queue.
///
/// This route is the half of the spawn closed loop that #1132 had to leave open:
/// a control could reach `dispatched`, and the room was told, but the host had
/// no way to *learn* it. Everything after — running the tool, acknowledging,
/// binding the session — hangs off this read.
///
/// Authorization is three facts and nothing else, all of them already proven or
/// checked before a row is read:
///   * the caller signed as a work host (`PrincipalKind::WorkHost` — only
///     [`crate::auth::require_principal`]'s signed branch installs one);
///   * the `{ws}` in the path is the workspace that signature was verified in;
///   * the `{host}` in the path is the signer.
///
/// The last two are redundant with the authenticator today (it pins both), and
/// they are written anyway: they are the checks that stay correct if the pin
/// ever moves, and a route that reads a queue must be able to state whose queue
/// it is without deferring to a module.
///
/// *What* the queue holds is the ledger's answer, not this route's: on a
/// member-scoped host it withholds every non-`kill` control its owner did not
/// request, and every shell (ADR-0188 R0.1 —
/// [`momo_t3::work_control::pending_controls_for_host_in_tx`]). On a shared
/// (workspace-scoped or cloud) host it withholds Claude spawns and Claude
/// `input` while the Claude opt-in is off (#3431, ADR-0193 D18).
pub async fn pending_controls(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, host)): Path<(String, String)>,
) -> Result<Json<PendingWorkControlsResponse>, ApiError> {
    if principal.kind != momo_auth::PrincipalKind::WorkHost {
        return Err(ApiError::forbidden(
            "pending controls require work host signature",
        ));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let host_id = path_uuid(&host, "invalid work host id")?;
    if Some(host_id) != principal.token_id {
        // A host asking for another host's queue learns only that its signature
        // was fine — the same sentence a bad signature gets.
        return Err(crate::work_host_auth::signed_request_unauthorized());
    }

    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    let (controls, envelopes, letters) = settle(
        "work_hosts.pending_controls",
        tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let controls = momo_t3::work_control::pending_controls_for_host_in_tx(
                    conn,
                    workspace_id,
                    host_id,
                    claude_subscription_agents_enabled,
                )
                .await?;
                // ADR-0146 개정 D-10 (#3023): a signed control travels with
                // the person's signature, in the shape the host re-verifies.
                let envelopes = crate::human_control::envelopes_in_tx(conn, &controls).await?;
                // D-7: a member host is handed its owner's signed revocation
                // letters. A workspace host has no personal root to check them
                // against, so it gets none.
                let letters = match load_work_host(conn, host_id).await? {
                    Some(host) if host.scope == "member" => {
                        list_revocation_letters_in_tx(conn, workspace_id, host.owner_member_id)
                            .await?
                    }
                    _ => Vec::new(),
                };
                Ok(Ok((controls, envelopes, letters)))
            })
        })
        .await,
    )?;

    Ok(Json(PendingWorkControlsResponse {
        work_controls: controls
            .into_iter()
            .map(|control| {
                let envelope = envelopes.get(&control.id).cloned();
                WorkControlDto {
                    human_signature: envelope,
                    ..control_dto(control)
                }
            })
            .collect(),
        device_revocations: letters
            .into_iter()
            .map(|letter| DeviceRevocationDto {
                workspace_id: letter.workspace_id.to_string(),
                member_id: letter.member_id.to_string(),
                root_key_id: letter.root_key_id.to_string(),
                target_key_id: letter.target_key_id.to_string(),
                revoked_at_ms: letter.revoked_at_ms,
                signature: letter.signature,
                target_public_key: letter.target_public_key,
            })
            .collect(),
        // #3117: the host latches R2 on this (with its root pinned).
        human_control_signature_required: state.device_keys.human_control_signature_required,
    }))
}

/// `DELETE /v1/workspaces/{ws}/work-hosts/{host}` (Swift `revoke`, :460-528).
///
/// Owner **or** workspace admin, idempotent: revoking twice keeps the first
/// timestamp and answers 200 with the same row.
pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, host)): Path<(String, String)>,
) -> Result<Json<WorkHostResponse>, ApiError> {
    require_human(&principal, "work host management requires a human bearer")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let host_id = path_uuid(&host, "invalid work host id")?;
    let member_id = principal.member_id;

    let outcome = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                return Ok(Err(ApiError::forbidden("not a workspace member")));
            };
            let Some(ownership) = lock_work_host_ownership(conn, host_id).await? else {
                return Ok(Err(ApiError::not_found("work host not found")));
            };
            if ownership.owner_member_id != member_id && !role.is_admin() {
                return Ok(Err(ApiError::forbidden(
                    "work host revoke requires owner or workspace admin",
                )));
            }
            let was_live = load_work_host(conn, host_id)
                .await?
                .is_some_and(|record| record.revoked_at_ms.is_none());
            mark_work_host_revoked(conn, host_id).await?;
            // ADR-0188 D5 (#3000): a revoked host can answer no permission
            // request, so none of its sessions' requests stays decidable.
            momo_t3::work_permission::cancel_pending_for_host_in_tx(conn, workspace_id, host_id)
                .await?;
            let record = load_work_host(conn, host_id).await?;
            // Idempotent revoke: only the one that revoked announces it.
            if let (true, Some(record)) = (was_live, &record) {
                emit_work_host_notice(conn, record, WORK_HOST_REVOKED, member_id).await?;
            }
            let names = match &record {
                Some(record) => {
                    foreign_owner_names(conn, std::slice::from_ref(record), member_id).await?
                }
                None => HashMap::new(),
            };
            Ok::<_, DbError>(Ok((record, names)))
        })
    })
    .await
    .map_err(|error| ApiError::internal("work_hosts.revoke", error))?;

    let (record, owner_names) = outcome?;
    let record =
        record.ok_or_else(|| ApiError::internal("work_hosts.revoke", "work host reload failed"))?;
    Ok(Json(WorkHostResponse {
        work_host: dto_for_viewer(record, member_id, &owner_names, &HashMap::new())?,
    }))
}

/// `POST /v1/workspaces/{ws}/work-hosts/{host}/heartbeat` — PUBLIC, signed v2
/// (Swift `heartbeat`, :218-278; ADR-0188 D7).
///
/// The order is the authenticator's: the query rule, the allow-list, the header
/// shape and the clock window are all judged **before** the database, so a flood
/// of stale or malformed heartbeats costs no query; then the stored key verifies
/// the v2 signature and the request id is consumed, in one transaction. Only
/// after that is `last_seen_at` stamped — guarded on `revoked_at IS NULL`, so a
/// revoke that lands between the two transactions still wins. Every rejection is
/// the same 401 as every other signed host request.
///
/// The body carries nothing the server reads: liveness is the fact of a fresh,
/// signed, never-seen request. Whatever bytes are sent are covered by the
/// signature's body digest, and an empty body is the normal case.
///
/// ## Provenance (ADR-0146, B2.5)
///
/// One of the places in this server where an actor's Ed25519 signature
/// arrives. The v2 signature was already verified for authentication, and
/// `record_provenance` re-derives the same bytes and stores the proof under
/// `work_host.heartbeat` — the same entity the v1 heartbeat recorded, now over
/// `momo.work_host.request.v2` bytes (a fresh request id per beat, so every beat
/// is its own row rather than a v1 signature re-presented inside the window).
/// The liveness stamp is the host-signature-induced state transition ADR-0146
/// §범위 3 names.
///
/// The record is written **after** `touch_work_host_last_seen`, in the same
/// transaction: a host revoked mid-flight leaves neither a stamp nor a
/// provenance row.
pub async fn heartbeat(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    Path((workspace, host)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<WorkHostResponse>, ApiError> {
    if body.len() > MAX_SIGNED_BODY_BYTES {
        return Err(signed_request_unauthorized());
    }
    // No principal: a daemon holds a signing key, never a bearer token, so the
    // workspace comes from the path. An id that does not parse cannot have been
    // signed, so it answers the signature 401 rather than a 400 — the caller
    // learns nothing either way (the `terminal_attach::validate` rule).
    let (Ok(workspace_id), Ok(host_id)) = (Uuid::parse_str(&workspace), Uuid::parse_str(&host))
    else {
        return Err(signed_request_unauthorized());
    };

    let signed =
        authenticate_signed_host_request(&state, &method, &uri, &headers, &body, workspace_id)
            .await?;
    // The authenticator pins the signer to the `{host}` segment of this path
    // (`scoped_host_id_from_path`). Restated because a route that stamps a host
    // alive must be able to say which host without deferring to a module.
    if signed.host_id != host_id {
        return Err(signed_request_unauthorized());
    }
    let signature = signed.signature;

    // Only parse the signed snapshot after verification. Empty and legacy
    // beats keep folders but clear the login reading. Never echo bad input.
    let heartbeat = if body.is_empty() {
        HeartbeatBody::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError::bad_request("invalid heartbeat announcement"))?
    };
    let announced = heartbeat
        .folders
        .map(validated_announced_folders)
        .transpose()?;
    let codex_login = heartbeat.codex_login;

    let outcome = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        let announced = announced.clone();
        Box::pin(async move {
            if !touch_work_host_last_seen(conn, host_id, codex_login).await? {
                return Ok(None);
            }
            if let Some(folders) = &announced {
                if !replace_work_host_folders(conn, workspace_id, host_id, folders).await? {
                    return Ok(None);
                }
            }
            // ADR-0146: the same verified signature, recorded as provenance.
            match record_provenance(
                conn,
                workspace_id,
                &EntityRef::new(ENTITY_WORK_HOST_HEARTBEAT, host_id),
                // A host is not a member: the signer is its stored key, and
                // attributing this to the owning human would be a false record.
                &Signer::work_host(&signature.signer_pubkey_b64),
                &signature.signature_b64,
                &signature.action(workspace_id, host_id),
            )
            .await
            {
                Ok(_) => {}
                Err(ProvenanceError::SignatureRejected { .. }) => {
                    return Err(DbError::Sqlx(momo_db::sqlx::Error::Protocol(
                        HEARTBEAT_PROVENANCE_REFUSED.to_string(),
                    )));
                }
                Err(ProvenanceError::Db(error)) => return Err(DbError::from(error)),
            }
            Ok::<_, DbError>(load_work_host(conn, host_id).await?)
        })
    })
    .await;

    let record = match outcome {
        Err(DbError::Sqlx(momo_db::sqlx::Error::Protocol(ref message)))
            if message == HEARTBEAT_PROVENANCE_REFUSED =>
        {
            return Err(signed_request_unauthorized());
        }
        outcome => outcome.map_err(|error| ApiError::internal("work_hosts.heartbeat", error))?,
    }
    // `None`: revoked between the authentication and the stamp.
    .ok_or_else(signed_request_unauthorized)?;
    Ok(Json(WorkHostResponse {
        work_host: work_host_dto(record)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_and_type_are_closed_vocabularies() {
        assert_eq!(validated_scope(" Workspace ").unwrap(), "workspace");
        assert_eq!(validated_scope("member").unwrap(), "member");
        assert_eq!(
            validated_scope("everyone").unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(validated_type("CLOUD").unwrap(), "cloud");
        assert!(validated_type("vm").is_err());
    }

    /// ADR-0188 R0.1: an `app` host is a remote host whatever scope it asks
    /// for — refused by name with a code, not rewritten. Every other type keeps
    /// both scopes here; who may pick `workspace` is the handler's role check.
    #[test]
    fn an_app_host_registers_member_scoped_or_not_at_all() {
        let refused = validated_scope_for_type("workspace", "app").unwrap_err();
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        assert_eq!(refused.code, Some("app_host_member_scope_required"));
        assert!(validated_scope_for_type("member", "app").is_ok());
        for host_type in ["workd", "cloud"] {
            for scope in ["member", "workspace"] {
                assert!(
                    validated_scope_for_type(scope, host_type).is_ok(),
                    "{host_type}/{scope}"
                );
            }
        }
        // It judges the **normalised** values the validators return.
        assert_eq!(
            validated_scope_for_type(
                &validated_scope(" Workspace ").unwrap(),
                &validated_type("APP").unwrap()
            )
            .unwrap_err()
            .code,
            Some(REFUSAL_APP_HOST_MEMBER_SCOPE_REQUIRED)
        );
    }

    #[test]
    fn display_name_bounds_match_the_check_constraint() {
        assert!(validated_display_name("  ").is_err());
        assert_eq!(validated_display_name(" box ").unwrap(), "box");
        assert!(validated_display_name(&"x".repeat(80)).is_ok());
        assert!(validated_display_name(&"x".repeat(81)).is_err());
    }

    #[test]
    fn capabilities_are_sorted_boolean_flags_only() {
        let mut capabilities = BTreeMap::new();
        capabilities.insert("terminal_attach".to_string(), true);
        capabilities.insert("a.b-c".to_string(), false);
        let json = validated_capabilities(Some(&capabilities)).unwrap();
        assert_eq!(json, r#"{"a.b-c":false,"terminal_attach":true}"#);
        assert_eq!(validated_capabilities(None).unwrap(), "{}");

        capabilities.insert("codex_login".to_string(), true);
        assert!(validated_capabilities(Some(&capabilities)).is_err());

        let mut bad_key = BTreeMap::new();
        bad_key.insert("has space".to_string(), true);
        assert!(validated_capabilities(Some(&bad_key)).is_err());

        let mut too_many = BTreeMap::new();
        for index in 0..65 {
            too_many.insert(format!("k{index}"), true);
        }
        assert!(validated_capabilities(Some(&too_many)).is_err());
    }

    /// ADR-0188 D7: a heartbeat fails the way every signed host request fails
    /// — one 401 sentence, whichever check refused it — and its rollback
    /// sentinel is namespaced so no driver error reads as it.
    #[test]
    fn every_heartbeat_failure_is_the_signed_request_401() {
        let error = signed_request_unauthorized();
        assert_eq!(error.status, StatusCode::UNAUTHORIZED);
        assert_eq!(error.message, "invalid work host request signature");
        assert!(HEARTBEAT_PROVENANCE_REFUSED.starts_with("momo.work_hosts."));
        assert!(HEARTBEAT_PROVENANCE_REFUSED.ends_with(".v1"));
    }
}
