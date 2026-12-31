//! ADR-0250 P1–3, P6–7. Only the owner and their member host.
//! The host reports an observation, never a request to operate a terminal.
use std::{future::Future, pin::Pin};

use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::StatusCode,
    Extension, Json,
};
use momo_auth::{device_key::pane_stop_public_key_in_tx, human_control::db_now_ms, Principal};
use momo_db::{
    sqlx::{self, Row},
    DbError, PgConnection,
};
use momo_wire::project_pane::{
    self as wire, Observation, Registration, ReportState, StateReport, StopAck, StopCommand,
    StopProof,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{projects::visible_project_sql, shared::workspace_scope, work_items::person_session};
use crate::{
    auth::FullPersonSession, error::ApiError, work_host_auth::SignedHostRequest, AppState,
};

type Reply = Result<Json<Value>, ApiError>;
type Body<T> = Result<Json<T>, JsonRejection>;

fn missing() -> ApiError {
    ApiError::not_found("pane not found")
}
fn invalid() -> ApiError {
    ApiError::bad_request("invalid pane request")
}
fn conflict() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "pane state changed")
}
fn bad_proof() -> ApiError {
    ApiError::forbidden("invalid stop signature")
}

// Let a refusal roll back the entire change, even after a conditional insert.
struct Failure(ApiError);
impl From<ApiError> for Failure {
    fn from(e: ApiError) -> Self {
        Self(e)
    }
}
impl From<DbError> for Failure {
    fn from(e: DbError) -> Self {
        Self(ApiError::internal("project_panes", e))
    }
}
impl From<sqlx::Error> for Failure {
    fn from(e: sqlx::Error) -> Self {
        DbError::from(e).into()
    }
}
type Db<T> = Result<T, Failure>;

#[derive(Clone, Copy)]
struct Owner {
    ws: Uuid,
    member: Uuid,
}

impl Owner {
    fn person(
        ws: Uuid,
        p: &Principal,
        full: Option<Extension<FullPersonSession>>,
    ) -> Result<Self, ApiError> {
        person_session(p, full)?;
        workspace_scope(&ws.to_string(), p)?;
        Ok(Self {
            ws,
            member: p.member_id,
        })
    }

    async fn run<F>(
        self,
        state: &AppState,
        signed: Option<SignedHostRequest>,
        write: bool,
        f: F,
    ) -> Reply
    where
        F: for<'a> FnOnce(
                &'a mut PgConnection,
            ) -> Pin<Box<dyn Future<Output = Db<Value>> + Send + 'a>>
            + Send
            + 'static,
    {
        momo_db::with_tenant_tx_prelude(
            &state.pool,
            self.ws,
            |_| Box::pin(async { Ok(()) }),
            |_| Box::pin(async { Ok(()) }),
            move |c| {
                Box::pin(async move {
                    let role: Option<String> = sqlx::query_scalar(
                        "SELECT role::text FROM workspace_membership
                    WHERE workspace_id=$1 AND member_id=$2 FOR SHARE",
                    )
                    .bind(self.ws)
                    .bind(self.member)
                    .fetch_optional(&mut *c)
                    .await?;
                    if !matches!(role.as_deref(), Some("owner" | "admin" | "member")) {
                        return Err(missing().into());
                    }
                    // Serialize an owner's edits, including retries from different devices.
                    let lock = if write { "FOR NO KEY UPDATE" } else { "FOR SHARE" };
                    let member = sqlx::query(&format!(
                        "SELECT id FROM member WHERE workspace_id=$1 AND id=$2
                    AND kind='human' AND status='active' AND deleted_at IS NULL {lock}"
                    ))
                    .bind(self.ws)
                    .bind(self.member)
                    .fetch_optional(&mut *c)
                    .await?;
                    member.ok_or_else(missing)?;
                    if let Some(signer) = signed {
                        // The v2 middleware consumed the request id in a different transaction.
                        sqlx::query(
                            "SELECT 1 FROM work_host WHERE workspace_id=$1 AND id=$2 AND owner_member_id=$3
                        AND scope='member' AND revoked_at IS NULL AND public_key=$4 FOR SHARE",
                        )
                        .bind(self.ws)
                        .bind(signer.host_id)
                        .bind(self.member)
                        .bind(signer.signature.signer_pubkey_b64)
                        .fetch_optional(&mut *c)
                        .await?
                        .ok_or_else(missing)?;
                    }
                    f(c).await
                })
            },
        )
        .await
        .map(Json)
        .map_err(|Failure(e)| e)
    }

    async fn project(self, c: &mut PgConnection, id: Uuid, active: bool) -> Db<()> {
        sqlx::query("SELECT 1 FROM project WHERE workspace_id=$1 AND id=$2 AND (NOT $3 OR state='active') FOR SHARE")
            .bind(self.ws)
            .bind(id)
            .bind(active)
            .fetch_optional(&mut *c)
            .await?
            .ok_or_else(missing)?;
        sqlx::query(&format!(
            "SELECT 1 {} AND p.id=$3 FOR SHARE OF pm",
            visible_project_sql()
        ))
        .bind(self.ws)
        .bind(self.member)
        .bind(id)
        .fetch_optional(c)
        .await?
        .ok_or_else(missing)?;
        Ok(())
    }

    async fn list(self, state: &AppState, project: Option<Uuid>) -> Reply {
        self.run(state, None, false, move |c| {
            Box::pin(async move {
                if let Some(id) = project {
                    self.project(c, id, false).await?;
                }
                // Owner and seat predicates precede ordering, including for the all-projects read.
                // Expiry changes the projection even if the host never comes back.
                let sql = format!(
                    "SELECT jsonb_build_object('id',x.id,'projectId',x.project_id,
                'hostId',x.host_id,'generation',x.generation,'tool',x.tool,'label',x.label,
                'hostAlias',x.host_alias,'version',x.version,'activity',x.activity,
                'startedAtMs',floor(extract(epoch FROM x.started_at)*1000)::bigint,
                'state',CASE WHEN x.state='stopping' AND s.expires_at<=clock_timestamp()
                             THEN 'checking' ELSE x.state END)
                FROM project_pane x JOIN work_host h ON h.workspace_id=x.workspace_id AND h.id=x.host_id
                LEFT JOIN pane_stop s ON s.workspace_id=x.workspace_id AND s.pane_id=x.id AND s.outcome IS NULL
                WHERE x.workspace_id=$1 AND x.owner_id=$2 AND x.ended_at IS NULL AND x.withdrawn_at IS NULL
                  AND h.revoked_at IS NULL AND h.scope='member'
                  AND ($3::uuid IS NULL OR x.project_id=$3)
                  AND (x.project_id IS NULL OR EXISTS(SELECT 1 {} AND p.id=x.project_id))
                ORDER BY x.started_at DESC,x.id",
                    visible_project_sql()
                );
                let panes: Vec<Value> = sqlx::query_scalar(&sql).bind(self.ws).bind(self.member).bind(project).fetch_all(&mut *c).await?;
                Ok(json!({"panes":panes,"serverTimeMs":db_now_ms(c).await?}))
            })
        })
        .await
    }
}

pub async fn list(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(ws): Path<Uuid>,
) -> Reply {
    Owner::person(ws, &p, full)?.list(&state, None).await
}

pub async fn project_list(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((ws, id)): Path<(Uuid, Uuid)>,
) -> Reply {
    Owner::person(ws, &p, full)?.list(&state, Some(id)).await
}

pub async fn groups(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(ws): Path<Uuid>,
) -> Reply {
    let me = Owner::person(ws, &p, full)?;
    me.run(&state, None, false, move |c| {
        Box::pin(async move {
            let sql = format!(
                "SELECT jsonb_build_object('id',g.id,'name',g.name,'position',g.position,
            'collapsed',g.collapsed,'projectIds',COALESCE((SELECT jsonb_agg(e.project_id ORDER BY e.position,e.project_id)
                FROM project_group_entry e WHERE e.workspace_id=$1 AND e.member_id=$2 AND e.group_id=g.id
                AND EXISTS(SELECT 1 {} AND p.id=e.project_id)),'[]'::jsonb))
            FROM project_group g WHERE g.workspace_id=$1 AND g.member_id=$2 ORDER BY g.position,g.id",
                visible_project_sql()
            );
            let groups: Vec<Value> = sqlx::query_scalar(&sql).bind(ws).bind(me.member).fetch_all(c).await?;
            Ok(json!({"groups":groups}))
        })
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupEdit {
    client_request_id: Uuid,
    name: Option<String>,
    position: Option<i32>,
    collapsed: Option<bool>,
    project_ids: Option<Vec<Uuid>>,
}

pub async fn create_group(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(ws): Path<Uuid>,
    body: Body<GroupEdit>,
) -> Reply {
    edit_group(&state, Owner::person(ws, &p, full)?, None, body).await
}

pub async fn update_group(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((ws, id)): Path<(Uuid, Uuid)>,
    body: Body<GroupEdit>,
) -> Reply {
    edit_group(&state, Owner::person(ws, &p, full)?, Some(id), body).await
}

async fn edit_group(
    state: &AppState,
    me: Owner,
    target: Option<Uuid>,
    body: Body<GroupEdit>,
) -> Reply {
    let Json(edit) = body.map_err(|_| invalid())?;
    let name = edit
        .name
        .map(|s| wire::display_name(&s, 80).ok_or_else(invalid))
        .transpose()?;
    if (target.is_none() && name.is_none()) || edit.position.is_some_and(|n| n < 0) {
        return Err(invalid());
    }
    me.run(state, None, true, move |c| {
        Box::pin(async move {
            let (ws, owner, request) = (me.ws, me.member, edit.client_request_id);
            let previous: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM project_group
            WHERE workspace_id=$1 AND member_id=$2 AND $3=ANY(request_ids)",
            )
            .bind(ws)
            .bind(owner)
            .bind(request)
            .fetch_optional(&mut *c)
            .await?;
            if let Some(id) = previous {
                if target.is_some_and(|t| t != id) {
                    return Err(missing().into());
                }
                return Ok(json!({"id":id}));
            }
            // The member lock serializes counts with inserts. Check retries before limits.
            let full: bool = if let Some(group) = target {
                sqlx::query_scalar("SELECT cardinality(request_ids)>=4096 FROM project_group
                    WHERE workspace_id=$1 AND member_id=$2 AND id=$3")
                    .bind(ws).bind(owner).bind(group).fetch_optional(&mut *c).await?.ok_or_else(missing)?
            } else {
                sqlx::query_scalar("SELECT count(*)>=100 FROM project_group WHERE workspace_id=$1 AND member_id=$2")
                    .bind(ws).bind(owner).fetch_one(&mut *c).await?
            };
            if full {
                return Err(conflict().into());
            }
            if let Some(ids) = &edit.project_ids {
                let mut sorted = ids.clone();
                sorted.sort_unstable();
                sorted.dedup();
                if sorted.len() != ids.len() || ids.len() > 200 {
                    return Err(invalid().into());
                }
                for id in sorted {
                    me.project(c, id, false).await?;
                }
            }
            let id: Uuid = if let Some(id) = target {
                sqlx::query_scalar(
                    "UPDATE project_group SET name=COALESCE($4,name),position=COALESCE($5,position),
                collapsed=COALESCE($6,collapsed), request_ids=array_append(request_ids,$7)
                WHERE workspace_id=$1 AND member_id=$2 AND id=$3 RETURNING id",
                )
                .bind(ws)
                .bind(owner)
                .bind(id)
                .bind(name)
                .bind(edit.position)
                .bind(edit.collapsed)
                .bind(request)
                .fetch_optional(&mut *c)
                .await?
                .ok_or_else(missing)?
            } else {
                sqlx::query_scalar(
                    "INSERT INTO project_group(workspace_id,member_id,name,position,collapsed,request_ids)
                VALUES($1,$2,$3,$4,$5,ARRAY[$6]::uuid[]) RETURNING id",
                )
                .bind(ws)
                .bind(owner)
                .bind(name)
                .bind(edit.position.unwrap_or(0))
                .bind(edit.collapsed.unwrap_or(false))
                .bind(request)
                .fetch_one(&mut *c)
                .await?
            };
            if let Some(ids) = edit.project_ids {
                sqlx::query("UPDATE project_group_entry SET group_id=NULL WHERE workspace_id=$1 AND member_id=$2 AND group_id=$3")
                    .bind(ws)
                    .bind(owner)
                    .bind(id)
                    .execute(&mut *c)
                    .await?;
                sqlx::query(
                    "INSERT INTO project_group_entry(workspace_id,member_id,group_id,project_id,position)
                SELECT $1,$2,$3,x.id,x.pos::integer FROM unnest($4::uuid[]) WITH ORDINALITY x(id,pos)
                ON CONFLICT(workspace_id,member_id,project_id) DO UPDATE SET group_id=EXCLUDED.group_id,position=EXCLUDED.position",
                )
                .bind(ws)
                .bind(owner)
                .bind(id)
                .bind(ids)
                .execute(c)
                .await?;
            }
            Ok(json!({"id":id}))
        })
    })
    .await
}

async fn changed(
    c: &mut PgConnection,
    me: Owner,
    pane: Uuid,
    version: i64,
    pending: Option<i64>,
    activity_only: bool,
) -> Db<()> {
    let channel = momo_messaging::read_state_channel(me.member);
    let payload = json!({
        "channel":channel,
        "data":{"type":"project_pane.changed","v":1,"payload":{"pane_id":pane,"version":version}},
        "idempotency_key":format!("{channel}:project_pane.changed:{pane}:{version}")
    });
    // Only replace a signal that has never been claimed and is still inside
    // its original window. A lifecycle transition flushes it immediately.
    if let Some(id) = pending {
        let updated = sqlx::query(
            "UPDATE outbox SET payload=$3,available_at=CASE WHEN $4 THEN available_at ELSE clock_timestamp() END
             WHERE workspace_id=$1 AND id=$2 AND status='pending' AND attempts=0
               AND available_at>clock_timestamp() AND kind='broadcast'
               AND payload->>'channel'=$6 AND payload->'data'->>'type'='project_pane.changed'
               AND payload->'data'->'payload'->>'pane_id'=$5")
            .bind(me.ws).bind(id).bind(&payload).bind(activity_only).bind(pane.to_string()).bind(channel)
            .execute(&mut *c).await?;
        if updated.rows_affected() == 1 {
            return Ok(());
        }
    }
    let id = momo_outbox::emit_outbox(
        &mut *c,
        me.ws,
        momo_outbox::OutboxKind::Broadcast,
        "publish",
        &payload,
        None,
    )
    .await?;
    if activity_only {
        sqlx::query(
            "UPDATE outbox SET available_at=clock_timestamp()+interval '1 second'
            WHERE workspace_id=$1 AND id=$2",
        )
        .bind(me.ws)
        .bind(id)
        .execute(&mut *c)
        .await?;
        sqlx::query("UPDATE project_pane SET activity_outbox_id=$4 WHERE workspace_id=$1 AND owner_id=$2 AND id=$3")
            .bind(me.ws).bind(me.member).bind(pane).bind(id).execute(c).await?;
    }
    Ok(())
}

fn signer(
    ws: Uuid,
    host: Uuid,
    proof: Option<Extension<SignedHostRequest>>,
) -> Result<(Owner, SignedHostRequest), ApiError> {
    let Some(Extension(s)) = proof else {
        return Err(ApiError::forbidden("work host signature required"));
    };
    if ws != s.workspace_id || host != s.host_id {
        return Err(missing());
    }
    Ok((
        Owner {
            ws,
            member: s.owner_member_id,
        },
        s,
    ))
}

pub async fn register(
    State(state): State<AppState>,
    signed: Option<Extension<SignedHostRequest>>,
    Path((ws, host)): Path<(Uuid, Uuid)>,
    body: Body<Registration>,
) -> Reply {
    let (me, s) = signer(ws, host, signed)?;
    let Json(mut r) = body.map_err(|_| invalid())?;
    r.sanitize().ok_or_else(invalid)?;
    me.run(&state, Some(s), true, move |c| {
        Box::pin(async move {
            if let Some(id) = r.project_id {
                me.project(c, id, true).await?;
            }
            let full: bool = sqlx::query_scalar("SELECT count(*)>=128 FROM project_pane
                WHERE workspace_id=$1 AND owner_id=$2 AND ended_at IS NULL AND withdrawn_at IS NULL AND id<>$3")
                .bind(ws).bind(me.member).bind(r.pane_id).fetch_one(&mut *c).await?;
            if full {
                return Err(conflict().into());
            }
            let inserted = sqlx::query(
                "INSERT INTO project_pane(workspace_id,id,project_id,owner_id,host_id,generation,tool,label,host_alias)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(workspace_id,id) DO NOTHING",
            )
            .bind(ws)
            .bind(r.pane_id)
            .bind(r.project_id)
            .bind(me.member)
            .bind(host)
            .bind(r.generation)
            .bind(r.tool.as_str())
            .bind(r.label)
            .bind(r.host_alias)
            .execute(&mut *c)
            .await?;
            if inserted.rows_affected() == 1 {
                changed(c, me, r.pane_id, 1,None,false).await?;
            } else {
                sqlx::query(
                    "SELECT 1 FROM project_pane WHERE workspace_id=$1 AND id=$2 AND owner_id=$3
                AND host_id=$4 AND generation=$5 AND project_id IS NOT DISTINCT FROM $6 AND tool=$7
                AND ended_at IS NULL AND withdrawn_at IS NULL",
                )
                .bind(ws)
                .bind(r.pane_id)
                .bind(me.member)
                .bind(host)
                .bind(r.generation)
                .bind(r.project_id)
                .bind(r.tool.as_str())
                .fetch_optional(c)
                .await?
                .ok_or_else(missing)?;
            }
            Ok(json!({"id":r.pane_id}))
        })
    })
    .await
}

struct Run {
    id: Uuid,
    project: Option<Uuid>,
    host: Uuid,
    generation: Uuid,
    state: String,
    activity: Option<String>,
    activity_outbox_id: Option<i64>,
}

impl Owner {
    // Locate only an owned run first. Acquire the project and seat before the run, then
    // recheck the immutable identity under lock. A miss never reveals another owner's state.
    async fn locked_run(
        self,
        c: &mut PgConnection,
        id: Uuid,
        host: Option<Uuid>,
        generation: Uuid,
    ) -> Db<Run> {
        let project: Option<Uuid> = sqlx::query_scalar(
            "SELECT project_id FROM project_pane
            WHERE workspace_id=$1 AND id=$2 AND owner_id=$3 AND withdrawn_at IS NULL",
        )
        .bind(self.ws)
        .bind(id)
        .bind(self.member)
        .fetch_optional(&mut *c)
        .await?
        .ok_or_else(missing)?;
        if let Some(p) = project {
            self.project(c, p, false).await?;
        }
        let row = sqlx::query(
            "SELECT x.host_id,x.generation,x.state,x.activity,x.activity_outbox_id FROM project_pane x
            JOIN work_host h ON h.workspace_id=x.workspace_id AND h.id=x.host_id AND h.owner_member_id=x.owner_id
            WHERE x.workspace_id=$1 AND x.id=$2 AND x.owner_id=$3 AND x.withdrawn_at IS NULL
              AND ($4::uuid IS NULL OR x.host_id=$4) AND h.scope='member' AND h.revoked_at IS NULL
            FOR SHARE OF h FOR UPDATE OF x",
        )
        .bind(self.ws)
        .bind(id)
        .bind(self.member)
        .bind(host)
        .fetch_optional(c)
        .await?
        .ok_or_else(missing)?;
        if row.get::<Uuid, _>("generation") != generation {
            return Err(conflict().into());
        }
        Ok(Run {
            id,
            project,
            host: row.get("host_id"),
            generation: row.get("generation"),
            state: row.get("state"),
            activity: row.get("activity"),
            activity_outbox_id: row.get("activity_outbox_id"),
        })
    }
}

async fn transition(
    c: &mut PgConnection,
    me: Owner,
    run: &Run,
    next: &str,
    activity: Option<&str>,
) -> Db<()> {
    let activity_only = next == run.state;
    if activity_only && activity == run.activity.as_deref() {
        return Ok(());
    }
    let closed = matches!(next, "ended" | "withdrawn");
    let version: i64 = sqlx::query_scalar(
        "UPDATE project_pane SET state=$4,version=version+1,
        ended_at=CASE WHEN $4='ended' THEN clock_timestamp() END,
        withdrawn_at=CASE WHEN $4='withdrawn' THEN clock_timestamp() END,
        label=CASE WHEN NOT $5 THEN label END,
        host_alias=CASE WHEN NOT $5 THEN host_alias END,
        activity=CASE WHEN NOT $5 THEN $6::text END,
        activity_outbox_id=CASE WHEN $7 THEN activity_outbox_id END
        WHERE workspace_id=$1 AND id=$2 AND owner_id=$3 AND ended_at IS NULL AND withdrawn_at IS NULL
        RETURNING version",
    )
    .bind(me.ws).bind(run.id).bind(me.member).bind(next).bind(closed).bind(activity).bind(activity_only)
    .fetch_optional(&mut *c).await?.ok_or_else(conflict)?;
    changed(
        c,
        me,
        run.id,
        version,
        run.activity_outbox_id,
        activity_only,
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopRequest {
    client_request_id: Uuid,
    generation: Uuid,
    #[serde(default, deserialize_with = "wire::present_proof")]
    human_signature: Option<StopProof>,
}

async fn verify_proof(
    c: &mut PgConnection,
    cmd: &mut StopCommand,
    instance: Option<&str>,
) -> Db<bool> {
    let Some(proof) = &cmd.human_signature else {
        return Ok(true);
    };
    cmd.instance_id = instance.map(str::to_owned);
    cmd.device_public_key =
        pane_stop_public_key_in_tx(c, cmd.workspace_id, cmd.owner_id, proof.device_key_id).await?;
    Ok(cmd.valid_signature())
}

fn receipt(nonce: Uuid, expires: i64, now: i64) -> Value {
    json!({"nonce":nonce,"expiresAtMs":expires,"expiresInMs":(expires-now).clamp(0,30_000)})
}

pub async fn stop(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((ws, id)): Path<(Uuid, Uuid)>,
    body: Body<StopRequest>,
) -> Reply {
    let me = Owner::person(ws, &p, full)?;
    let Json(r) = body.map_err(|_| invalid())?;
    let instance = state.device_keys.instance_id.clone();
    me.run(&state, None, true, move |c| {
        Box::pin(async move {
            let run = me.locked_run(c, id, None, r.generation).await?;
            let now = db_now_ms(c).await?;
            let (nonce, issued, expires) = r
                .human_signature
                .as_ref()
                .map_or_else(|| (Uuid::new_v4(), now, now + 30_000), |s| (s.nonce, s.issued_at_ms, s.expires_at_ms));
            let mut cmd = StopCommand {
                workspace_id: ws,
                project_id: run.project,
                owner_id: me.member,
                host_id: run.host,
                pane_id: id,
                generation: run.generation,
                client_request_id: r.client_request_id,
                nonce,
                expires_at_ms: expires,
                expires_in_ms: 0,
                human_signature: r.human_signature,
                instance_id: None,
                device_public_key: None,
            };
            if !verify_proof(c, &mut cmd, instance.as_deref()).await? {
                return Err(bad_proof().into());
            }
            // A retry can retrieve only the original receipt. It never restarts the clock.
            let previous = sqlx::query(
                "SELECT pane_id,nonce,signature,client_request_id,
                floor(extract(epoch FROM expires_at)*1000)::bigint AS expires
            FROM pane_stop WHERE workspace_id=$1 AND owner_id=$2 AND (client_request_id=$3 OR $3=ANY(other_request_ids))",
            )
            .bind(ws)
            .bind(me.member)
            .bind(r.client_request_id)
            .fetch_optional(&mut *c)
            .await?;
            let proof = cmd.human_signature.as_ref().map(|s| json!(s));
            if let Some(row) = previous {
                if row.get::<Uuid, _>("pane_id") != id || (row.get::<Uuid, _>("client_request_id") == r.client_request_id && row.get::<Option<Value>, _>("signature") != proof) {
                    return Err(conflict().into());
                }
                return Ok(receipt(row.get("nonce"), row.get("expires"),db_now_ms(c).await?));
            }
            let now = db_now_ms(c).await?;
            if issued > now + 5_000 || expires <= now {
                return Err(bad_proof().into());
            }
            // Clock tolerance must never extend either the signed expiry or the server budget.
            let expires = expires.min(now+30_000);
            if run.state == "stopping" {
                let pending = sqlx::query(
                    "UPDATE pane_stop SET other_request_ids=array_append(other_request_ids,$3)
                     WHERE workspace_id=$1 AND pane_id=$2 AND outcome IS NULL AND expires_at>clock_timestamp() AND cardinality(other_request_ids)<64
                     RETURNING nonce,floor(extract(epoch FROM expires_at)*1000)::bigint AS expires",
                )
                .bind(ws)
                .bind(id)
                .bind(r.client_request_id)
                .fetch_optional(&mut *c)
                .await?
                .ok_or_else(conflict)?;
                return Ok(receipt(pending.get("nonce"), pending.get("expires"),db_now_ms(c).await?));
            }
            if run.state != "running" {
                return Err(conflict().into());
            }
            let online: bool = sqlx::query_scalar(&format!("SELECT {} FROM work_host h WHERE workspace_id=$1 AND id=$2", momo_wire::work_host_online_sql("h")))
                .bind(ws)
                .bind(run.host)
                .fetch_one(&mut *c)
                .await?;
            if !online {
                return Err(ApiError::coded(StatusCode::CONFLICT, "pane_offline", "host offline").into());
            }
            sqlx::query(
                "INSERT INTO pane_stop(workspace_id,pane_id,generation,owner_id,nonce,client_request_id,signature,issued_at,expires_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::bigint/1000.0),to_timestamp($9::bigint/1000.0))
            ON CONFLICT DO NOTHING RETURNING nonce",
            )
            .bind(ws)
            .bind(id)
            .bind(run.generation)
            .bind(me.member)
            .bind(nonce)
            .bind(r.client_request_id)
            .bind(proof)
            .bind(issued.min(now))
            .bind(expires)
            .fetch_optional(&mut *c)
            .await?
            .ok_or_else(conflict)?;
            transition(c, me, &run, "stopping",run.activity.as_deref()).await?;
            Ok(receipt(nonce, expires,db_now_ms(c).await?))
        })
    })
    .await
}

pub async fn pending(
    State(state): State<AppState>,
    signed: Option<Extension<SignedHostRequest>>,
    Path((ws, host)): Path<(Uuid, Uuid)>,
) -> Reply {
    let (me, s) = signer(ws, host, signed)?;
    let instance = state.device_keys.instance_id.clone();
    me.run(&state, Some(s), false, move |c| {
        Box::pin(async move {
            let sql = format!(
                "SELECT x.project_id,s.pane_id,s.generation,s.client_request_id,s.nonce,s.signature,
                floor(extract(epoch FROM s.expires_at)*1000)::bigint AS expires
            FROM pane_stop s JOIN project_pane x ON x.workspace_id=s.workspace_id AND x.id=s.pane_id
            JOIN work_host h ON h.workspace_id=x.workspace_id AND h.id=x.host_id
            WHERE s.workspace_id=$1 AND s.owner_id=$2 AND x.host_id=$3 AND x.owner_id=$2
              AND x.state='stopping' AND x.withdrawn_at IS NULL AND s.outcome IS NULL
              AND x.generation=s.generation AND s.expires_at>clock_timestamp() AND {}
              AND (x.project_id IS NULL OR EXISTS(SELECT 1 {} AND p.id=x.project_id))
            ORDER BY s.expires_at,s.nonce FOR SHARE OF x,s",
                momo_wire::work_host_online_sql("h"),
                visible_project_sql()
            );
            let rows = sqlx::query(&sql)
                .bind(ws)
                .bind(me.member)
                .bind(host)
                .fetch_all(&mut *c)
                .await?;
            let mut verified = Vec::new();
            for row in rows {
                let proof: Option<StopProof> = row
                    .get::<Option<Value>, _>("signature")
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|_| bad_proof())?;
                let mut cmd = StopCommand {
                    workspace_id: ws,
                    project_id: row.get("project_id"),
                    owner_id: me.member,
                    host_id: host,
                    pane_id: row.get("pane_id"),
                    generation: row.get("generation"),
                    client_request_id: row.get("client_request_id"),
                    nonce: row.get("nonce"),
                    expires_at_ms: proof
                        .as_ref()
                        .map_or_else(|| row.get("expires"), |p| p.expires_at_ms),
                    expires_in_ms: 0,
                    human_signature: proof,
                    instance_id: None,
                    device_public_key: None,
                };
                if verify_proof(c, &mut cmd, instance.as_deref()).await? {
                    verified.push((cmd, row.get::<i64, _>("expires")));
                }
            }
            let now = db_now_ms(c).await?;
            let stops: Vec<_> = verified
                .into_iter()
                .filter_map(|(mut cmd, deadline)| {
                    cmd.expires_in_ms = deadline.min(cmd.expires_at_ms) - now;
                    (1..=30_000).contains(&cmd.expires_in_ms).then_some(cmd)
                })
                .collect();
            Ok(json!({"stops":stops}))
        })
    })
    .await
}

pub async fn ack(
    State(state): State<AppState>,
    signed: Option<Extension<SignedHostRequest>>,
    Path((ws, host, nonce)): Path<(Uuid, Uuid, Uuid)>,
    body: Body<StopAck>,
) -> Reply {
    let (me, s) = signer(ws, host, signed)?;
    let Json(r) = body.map_err(|_| invalid())?;
    me.run(&state, Some(s), true, move |c| {
        Box::pin(async move {
            let run = me.locked_run(c, r.pane_id, Some(host), r.generation).await?;
            let row = sqlx::query(
                "SELECT outcome,expires_at>clock_timestamp() AS live FROM pane_stop
            WHERE workspace_id=$1 AND nonce=$2 AND pane_id=$3 AND owner_id=$4 AND generation=$5 FOR UPDATE",
            )
            .bind(ws)
            .bind(nonce)
            .bind(run.id)
            .bind(me.member)
            .bind(r.generation)
            .fetch_optional(&mut *c)
            .await?
            .ok_or_else(missing)?;
            let next = match r.outcome {
                Observation::Running => "running",
                Observation::Ended => "ended",
            };
            if let Some(previous) = row.get::<Option<String>, _>("outcome") {
                if previous != next {
                    return Err(conflict().into());
                }
            } else {
                if !row.get::<bool, _>("live") || run.state != "stopping" {
                    return Err(conflict().into());
                }
                sqlx::query("UPDATE pane_stop SET outcome=$3 WHERE workspace_id=$1 AND nonce=$2")
                    .bind(ws)
                    .bind(nonce)
                    .bind(next)
                    .execute(&mut *c)
                    .await?;
                transition(c, me, &run, next,run.activity.as_deref()).await?;
            }
            Ok(json!({"ok":true}))
        })
    })
    .await
}

pub async fn report(
    State(state): State<AppState>,
    signed: Option<Extension<SignedHostRequest>>,
    Path((ws, host, id)): Path<(Uuid, Uuid, Uuid)>,
    body: Body<StateReport>,
) -> Reply {
    let (me, s) = signer(ws, host, signed)?;
    let Json(r) = body.map_err(|_| invalid())?;
    if r.state != ReportState::Running && r.activity.is_some() {
        return Err(invalid());
    }
    me.run(&state, Some(s), true, move |c| {
        Box::pin(async move {
            // The app may lose the reply while it moves a live process. A closed
            // registration is immutable and only the original host can retry.
            if r.state == ReportState::Withdrawn {
                let withdrawn: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM project_pane WHERE workspace_id=$1 AND id=$2
                     AND owner_id=$3 AND host_id=$4 AND generation=$5 AND withdrawn_at IS NOT NULL)",
                ).bind(ws).bind(id).bind(me.member).bind(host).bind(r.generation)
                .fetch_one(&mut *c).await?;
                if withdrawn {
                    return Ok(json!({"ok":true}));
                }
            }
            let run = me.locked_run(c, id, Some(host), r.generation).await?;
            match (run.state.as_str(), r.state) {
                ("ended", ReportState::Ended) => {}
                ("ended", _) => return Err(conflict().into()),
                (_, ReportState::Running) => {
                    // Only the database clock decides whether a signed live report
                    // may reconcile a stop. Never cancel a command still in flight.
                    let mut next = "running";
                    if run.state == "stopping" {
                        let expired = sqlx::query(
                            "UPDATE pane_stop SET outcome='expired' WHERE workspace_id=$1 AND pane_id=$2
                             AND outcome IS NULL AND expires_at<=clock_timestamp()",
                        ).bind(ws).bind(id).execute(&mut *c).await?;
                        if expired.rows_affected()==0 {
                            next = "stopping";
                        }
                    }
                    transition(c, me, &run, next, r.activity.map(wire::Activity::as_str)).await?;
                }
                (_, state) => {
                    let next = if state == ReportState::Ended { "ended" } else { "withdrawn" };
                    sqlx::query("UPDATE pane_stop SET outcome=$3 WHERE workspace_id=$1 AND pane_id=$2 AND outcome IS NULL")
                        .bind(ws).bind(id).bind(next).execute(&mut *c).await?;
                    transition(c, me, &run, next,None).await?;
                }
            }
            Ok(json!({"ok":true}))
        })
    })
    .await
}
