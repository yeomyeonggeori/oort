use futures::future::BoxFuture;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::moderation::{file_report_in_tx, NewReport, ReportOutcome, ReportTarget};
use momo_db::stickers::{blocked_expression_sql, StickerBlocks};
use momo_db::{with_tenant_tx_prelude, PgConnection, PgPool};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use sqlx::{postgres::PgRow, Row};
use uuid::Uuid;

use crate::media::{Processed, Rendition};
use crate::{
    hash, version, Choice, Error, Kind, Metadata, Origin, Patch, Report, LIVE_DRAFTS,
    PHOTO_PROMPTS, QUOTA,
};

#[derive(Clone, Copy, Debug)]
pub struct Actor {
    pub workspace: Uuid,
    pub member: Uuid,
}

#[derive(Debug)]
pub struct Member {
    pub human: bool,
    pub role: String,
}
impl Member {
    pub fn admin(&self) -> bool {
        matches!(self.role.as_str(), "owner" | "admin")
    }
}

/// **The one predicate behind `expression_adder`** (ADR-0186 v8 X8-3): a live human, not a
/// guest, satisfying the add policy *as it is now*; and when the picture shows a face
/// (`subject`), also exactly that person. The decision route, the push audience, the
/// preview/replace authorization and the direct API all ask this function and nothing
/// else; a display name, a tag or a prompt is never an input.
pub fn adder_allows(policy: &str, member: &Member, subject: Option<Uuid>, decider: Uuid) -> bool {
    member.human
        && member.role != "guest"
        && (policy != "admins" || member.admin())
        && subject.is_none_or(|face| face == decider)
}

/// [`adder_allows`] for one person, read **without taking the catalog lock** (the push
/// judgment and the preview read; the decision itself re-asks under the lock in
/// [`crate::action::choose_in_tx`]). A person who is not an active member of the
/// workspace is simply not allowed.
pub async fn adder_allows_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    member: Uuid,
    subject: Option<Uuid>,
) -> Result<bool, Error> {
    Ok(adder_in_tx(conn, workspace, member)
        .await?
        .is_some_and(|adder| adder.allows(subject)))
}

/// What [`adder_allows`] is asked with about one person: a read that puts many cards to them reads it
/// once ([`adder_in_tx`]).
#[derive(Debug)]
pub struct Adder {
    id: Uuid,
    member: Member,
    policy: String,
}

impl Adder {
    pub fn allows(&self, subject: Option<Uuid>) -> bool {
        adder_allows(&self.policy, &self.member, subject, self.id)
    }
}

/// The reading half of [`adder_allows_in_tx`]. `None` for a person who is not an active member.
pub async fn adder_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    member: Uuid,
) -> Result<Option<Adder>, Error> {
    let row = sqlx::query("SELECT m.kind::text AS kind, wm.role::text AS role FROM member m JOIN workspace_membership wm ON (wm.workspace_id,wm.member_id) = (m.workspace_id,m.id) WHERE m.workspace_id=$1 AND m.id=$2 AND m.status='active' AND m.deleted_at IS NULL")
        .bind(workspace).bind(member).fetch_optional(&mut *conn).await?;
    let Some(row) = row else { return Ok(None) };
    let policy: Option<String> =
        sqlx::query_scalar("SELECT add_policy FROM expression_catalog WHERE workspace_id=$1")
            .bind(workspace)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(Some(Adder {
        id: member,
        member: Member {
            human: row.try_get::<String, _>("kind")? == "human",
            role: row.try_get("role")?,
        },
        policy: policy.unwrap_or_else(|| "members".to_string()),
    }))
}

pub async fn transaction<T: Send, F>(pool: &PgPool, actor: Actor, body: F) -> Result<T, Error>
where
    F: for<'a> FnOnce(&'a mut PgConnection) -> BoxFuture<'a, Result<T, Error>> + Send,
{
    with_tenant_tx_prelude(pool,actor.workspace,
        |_|Box::pin(async {Ok::<_,Error>(())}),
        move |conn|Box::pin(async move {
            let safe:bool = sqlx::query_scalar("SELECT NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname = current_user").fetch_one(&mut *conn).await?;
            if !safe { return Err(Error::Role); }
            sqlx::query("SELECT set_config('app.expression_member_id',$1,true)").bind(actor.member.to_string()).execute(&mut *conn).await?;
            authorize(conn,actor).await?; Ok(())
        }),body).await
}

pub async fn authorize(conn: &mut PgConnection, actor: Actor) -> Result<Member, Error> {
    let row = sqlx::query("SELECT m.kind::text,wm.role::text FROM member m JOIN workspace_membership wm ON (wm.workspace_id,wm.member_id) = (m.workspace_id,m.id) WHERE m.workspace_id=$1 AND m.id=$2 AND m.status='active' AND m.deleted_at IS NULL FOR SHARE OF m,wm")
        .bind(actor.workspace).bind(actor.member).fetch_optional(&mut *conn).await?.ok_or(Error::NotFound)?;
    Ok(Member {
        human: row.try_get::<String, _>("kind")? == "human",
        role: row.try_get("role")?,
    })
}

pub(crate) async fn catalog(conn: &mut PgConnection, ws: Uuid) -> Result<(i64, String), Error> {
    sqlx::query("INSERT INTO expression_catalog(workspace_id) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(ws)
        .execute(&mut *conn)
        .await?;
    let row = sqlx::query(
        "SELECT version,add_policy FROM expression_catalog WHERE workspace_id=$1 FOR UPDATE",
    )
    .bind(ws)
    .fetch_one(&mut *conn)
    .await?;
    Ok((row.try_get("version")?, row.try_get("add_policy")?))
}

pub(crate) async fn can_add(
    conn: &mut PgConnection,
    actor: Actor,
    policy: &str,
    subject: Option<Uuid>,
) -> Result<(), Error> {
    // authorize already locked the person's active human membership (the subject's too:
    // a face is only ever the deciding person).
    let m = authorize(conn, actor).await?;
    if !adder_allows(policy, &m, subject, actor.member) {
        return Err(Error::Role);
    }
    Ok(())
}

/// How many direct drafts this person holds that are still live (not activated,
/// expired or approval-owned).
async fn live_drafts(conn: &mut PgConnection, actor: Actor) -> Result<i64, Error> {
    Ok(sqlx::query_scalar("SELECT count(*) FROM expression_draft WHERE workspace_id=$1 AND creator=$2 AND approval_id IS NULL AND state IN ('ready','manual_upload_required') AND expires_at>clock_timestamp()")
        .bind(actor.workspace).bind(actor.member).fetch_one(&mut *conn).await?)
}

/// Link-import preflight (#4829): the add role/policy and the person's live-draft
/// quota, proved BEFORE the server makes an outbound request on their behalf. Every
/// import that fetches ends in a draft row (ready, or a manual card), so this is
/// also what bounds how often one person can make the server fetch. `create_draft`
/// re-proves both after the fetch; this only refuses early.
pub async fn preflight_import(pool: &PgPool, actor: Actor) -> Result<(), Error> {
    transaction(pool, actor, move |conn| {
        Box::pin(async move {
            let (_, policy) = catalog(conn, actor.workspace).await?;
            can_add(conn, actor, &policy, None).await?;
            if live_drafts(conn, actor).await? >= LIVE_DRAFTS {
                return Err(Error::Quota);
            }
            Ok(())
        })
    })
    .await
}

pub async fn preflight_add(pool: &PgPool, actor: Actor) -> Result<(), Error> {
    transaction(pool, actor, move |conn| {
        Box::pin(async move {
            let (_, policy) = catalog(conn, actor.workspace).await?;
            can_add(conn, actor, &policy, None).await
        })
    })
    .await
}

/// Existing notifier polling pool discovers tenant IDs only; ALL reclamation
/// uses the existing RLS-bound write pool. Restart-safe, no process-local TTLs.
pub async fn sweep_expired(read_pool: &PgPool, write_pool: &PgPool) -> Result<u64, Error> {
    let safe: bool = sqlx::query_scalar(
        "SELECT NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname=current_user",
    )
    .fetch_one(write_pool)
    .await?;
    if !safe {
        return Err(Error::Role);
    }
    // Expired drafts, expired held assemblies (ADR-0218 G3.6) and due staging sets (§12 L8-3) are found together: one sweep. A held
    // assembly is due when its hour is up whether it is still `ready` or a reclaim already retired it
    // (`expired`): either way its header holds the agent's prompt, and the sweep deletes it.
    let workspaces:Vec<Uuid>=sqlx::query_scalar("SELECT workspace_id FROM (SELECT workspace_id FROM expression_draft WHERE state IN ('ready','manual_upload_required') AND expires_at<=clock_timestamp() UNION SELECT workspace_id FROM expression_assembly WHERE state IN ('ready','expired') AND expires_at<=clock_timestamp() UNION SELECT workspace_id FROM expression_set WHERE state='staging' AND expires_at<=clock_timestamp()) due LIMIT 100")
        .fetch_all(read_pool).await?;
    let mut bytes = 0;
    for ws in workspaces {
        bytes += momo_db::with_tenant_tx_prelude(
            write_pool,
            ws,
            |_| Box::pin(async { Ok::<_, Error>(()) }),
            |_| Box::pin(async { Ok(()) }),
            move |conn| Box::pin(async move { sweep_in_tx(conn, ws).await }),
        )
        .await?;
    }
    Ok(bytes)
}

/// What a draft becomes when it expires (the TTL sweep, and an approval that closes): its state, no
/// reason code, and **no agent words** — `origin.prompt` is blanked to JSON null (#4900, migration
/// 167). The row stays as a record; the kind, the source link and the original-photo pointer stay
/// with it. One fragment for both statements, so the two ways to expire cannot drift apart: the
/// immutability trigger lets `origin` change only into exactly this.
pub(crate) const EXPIRED_DRAFT_SET: &str =
    "state='expired',code=NULL,origin=jsonb_set(origin,'{prompt}','null'::jsonb)";

/// Tenant-scoped sweep: byte reclamation only, never activated receipts/names.
pub async fn sweep_in_tx(conn: &mut PgConnection, ws: Uuid) -> Result<u64, Error> {
    catalog(conn, ws).await?;
    // Locked by card, then by slot: the order the decision and the cards' end paths lock one card's
    // drafts in (`set::retire_proposed_in_tx`), so none of them waits on rows in the opposite order.
    sqlx::query("SELECT id FROM expression_draft WHERE workspace_id=$1 AND state IN ('ready','manual_upload_required') AND expires_at<=clock_timestamp() ORDER BY approval_id,candidate_index,id FOR UPDATE")
        .bind(ws).fetch_all(&mut *conn).await?;
    let n=sqlx::query("DELETE FROM expression_draft_image i USING expression_draft d WHERE (i.workspace_id,i.draft_id)=(d.workspace_id,d.id) AND d.workspace_id=$1 AND d.state <> 'activated' AND d.expires_at <= clock_timestamp()")
        .bind(ws).execute(&mut *conn).await?.rows_affected();
    sqlx::query(&format!("UPDATE expression_draft SET {EXPIRED_DRAFT_SET} WHERE workspace_id=$1 AND state IN ('ready','manual_upload_required') AND expires_at<=clock_timestamp()"))
        .bind(ws).execute(&mut *conn).await?;
    // Held assemblies (G3.6) follow the same hour, but their header goes with the bytes (it holds the
    // agent's prompt; a draft's header is a record). See `assembly::sweep_in_tx`.
    let held = crate::assembly::sweep_in_tx(conn, ws).await?;
    // Staging sets (ADR-0218 §12 L8-3) follow their own two hours: bytes and words back, head `expired`.
    Ok(n + held + crate::set::sweep_in_tx(conn, ws).await?)
}

pub(crate) async fn put_images(
    conn: &mut PgConnection,
    ws: Uuid,
    id: Uuid,
    revision: Option<i64>,
    media: &Processed,
) -> Result<(), Error> {
    for (variant, r) in media.variants() {
        let sql = if revision.is_some() {
            "INSERT INTO expression_draft_image(workspace_id,draft_id,variant,mime,bytes,sha256,width,height,frame_count,duration_ms,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)"
        } else {
            "INSERT INTO expression_image(workspace_id,expression_id,variant,mime,bytes,sha256,width,height,frame_count,duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
        };
        let query = sqlx::query(sql)
            .bind(ws)
            .bind(id)
            .bind(variant)
            .bind(&r.info.mime)
            .bind(&r.data)
            .bind(&r.info.sha256)
            .bind(r.info.width as i32)
            .bind(r.info.height as i32)
            .bind(r.info.frame_count as i32)
            .bind(r.info.duration_ms as i32);
        if let Some(rev) = revision {
            query.bind(rev).execute(&mut *conn).await?;
        } else {
            query.execute(&mut *conn).await?;
        }
    }
    Ok(())
}

pub(crate) async fn media_json(
    conn: &mut PgConnection,
    ws: Uuid,
    id: Uuid,
    draft: bool,
) -> Result<Value, Error> {
    let sql = if draft {
        "SELECT variant,mime,sha256,octet_length(bytes) AS size,width,height,frame_count,duration_ms FROM expression_draft_image WHERE workspace_id=$1 AND draft_id=$2"
    } else {
        "SELECT variant,mime,sha256,octet_length(bytes) AS size,width,height,frame_count,duration_ms FROM expression_image WHERE workspace_id=$1 AND expression_id=$2"
    };
    let rows = sqlx::query(sql)
        .bind(ws)
        .bind(id)
        .fetch_all(&mut *conn)
        .await?;
    let mut media = serde_json::Map::new();
    for row in rows {
        media.insert(row.try_get("variant")?,json!({"mime":row.try_get::<String,_>("mime")?,"sha256":row.try_get::<String,_>("sha256")?,
            "bytes":row.try_get::<i32,_>("size")?,"width":row.try_get::<i32,_>("width")?,"height":row.try_get::<i32,_>("height")?,
            "frameCount":row.try_get::<i32,_>("frame_count")?,"durationMs":row.try_get::<i32,_>("duration_ms")?}));
    }
    // Three renditions, or four with a moving picture's `still` (ADR-0218 §20): never anything else.
    if !["small", "large", "thumb"]
        .iter()
        .all(|variant| media.contains_key(*variant))
        || media.len() > 3 + usize::from(media.contains_key("still"))
    {
        return Err(Error::NotFound);
    }
    Ok(Value::Object(media))
}

pub(crate) fn metadata(row: &PgRow) -> Result<Metadata, Error> {
    Ok(Metadata {
        name: row.try_get("name")?,
        display_name: row.try_get("display_name")?,
        tags: serde_json::from_value(row.try_get("tags")?).map_err(|_| Error::Invalid)?,
        subject_member_id: row.try_get("subject_member_id")?,
    })
}
/// The wire `Origin` of a row (ADR-0218 G7): the stored `origin`, and for a `generated` one the
/// original-photo pointer from its own column (a uuid, or `null` for "words alone"). Every other
/// kind has no such key, so a client reads exactly the contract's closed shapes.
pub(crate) fn origin_json(row: &PgRow) -> Result<Value, Error> {
    let mut origin: Value = row.try_get("origin")?;
    if origin.get("kind").and_then(Value::as_str) == Some("generated") {
        let pointer: Option<Uuid> = row.try_get("origin_source_attachment_id")?;
        origin
            .as_object_mut()
            .ok_or(Error::Invalid)?
            .insert("sourceAttachmentId".into(), json!(pointer));
    }
    Ok(origin)
}
/// #5899: on an approval card a link is its host alone (`https://host/`). Every candidate of a card
/// is an agent's proposal, so the path, and anything the agent put in it, stays off the card, its
/// previews and its replays; a person's own draft (no `approval_id`) and a registered expression
/// keep the stored `https://host/path`.
fn card_link_host_only(origin: &mut Value) {
    if origin.get("kind").and_then(Value::as_str) != Some("url") {
        return;
    }
    let host = origin
        .get("sourceUrl")
        .and_then(Value::as_str)
        .and_then(|link| link.strip_prefix("https://"))
        .and_then(|rest| rest.split('/').next())
        .filter(|authority| !authority.is_empty())
        .map(|authority| format!("https://{authority}/"));
    if let (Some(host), Some(object)) = (host, origin.as_object_mut()) {
        object.insert("sourceUrl".into(), json!(host));
    }
}
pub(crate) async fn draft_json(conn: &mut PgConnection, row: &PgRow) -> Result<Value, Error> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let id: Uuid = row.try_get("id")?;
    let state: String = row.try_get("state")?;
    let mut origin = origin_json(row)?;
    if row.try_get::<Option<Uuid>, _>("approval_id")?.is_some() {
        card_link_host_only(&mut origin);
    }
    let mut v = serde_json::to_value(metadata(row)?).map_err(|_| Error::Invalid)?;
    let expires: chrono::DateTime<chrono::Utc> = row.try_get("expires_at")?;
    v.as_object_mut().ok_or(Error::Invalid)?.extend(json!({"draftId":id,"workspaceId":ws,"revision":row.try_get::<i64,_>("revision")?.to_string(),
        "origin":origin,"expiresAtMs":expires.timestamp_millis(),"state":state,"code":row.try_get::<Option<String>,_>("code")?,
        "media":if state=="ready" {media_json(conn,ws,id,true).await?} else {Value::Null}}).as_object().ok_or(Error::Invalid)?.clone());
    Ok(v)
}
pub(crate) async fn expression_json(conn: &mut PgConnection, row: &PgRow) -> Result<Value, Error> {
    // What was registered in this transaction, and the receipt of it: nothing a block is about yet.
    expression_json_keyed(conn, row, false, false).await
}
/// [`expression_json`], and — only when `agent_keys` — the two optional keys of ADR-0218 §19 Y2.5:
/// `proposedBy` (the agent that proposed it, card or not) and `selfRegistered: true` (registered without
/// a card). The flag is the server setting §20 Z2-7 names (`EXPRESSION_RENDITION_TABLE`), and it is read
/// **at response time only**: every stored copy (a draft's receipt, a card's result) stays key-free, so
/// turning the setting off takes the keys out of every answer again (Y8).
///
/// A picture in `blocks` is answered `hidden` with no media, whatever its row says (§23.4): a report undone at the desk
/// does not bring it back. A deleted one stays deleted.
pub(crate) async fn expression_json_keyed(
    conn: &mut PgConnection,
    row: &PgRow,
    agent_keys: bool,
    blocked: bool,
) -> Result<Value, Error> {
    let ws: Uuid = row.try_get("workspace_id")?;
    let id: Uuid = row.try_get("id")?;
    let mut status: String = row.try_get("status")?;
    if status == "active" && blocked {
        status = "hidden".into();
    }
    let mut v = serde_json::to_value(metadata(row)?).map_err(|_| Error::Invalid)?;
    let created: chrono::DateTime<chrono::Utc> = row.try_get("created_at")?;
    // ADR-0218 §10 J6: the server always says the kind (the contract leaves the key optional only so
    // that an older payload still reads).
    v.as_object_mut().ok_or(Error::Invalid)?.extend(json!({"id":id,"workspaceId":ws,"version":row.try_get::<i64,_>("version")?.to_string(),
        "origin":origin_json(row)?,"createdBy":row.try_get::<Uuid,_>("created_by")?,"createdAtMs":created.timestamp_millis(),"status":status,
        "kind":row.try_get::<String,_>("kind")?,
        "media":if status=="active" {media_json(conn,ws,id,false).await?} else {Value::Null}}).as_object().ok_or(Error::Invalid)?.clone());
    if agent_keys {
        let object = v.as_object_mut().ok_or(Error::Invalid)?;
        if let Some(agent) = row.try_get::<Option<Uuid>, _>("proposed_by")? {
            object.insert("proposedBy".into(), json!(agent));
        }
        if row.try_get::<Option<Uuid>, _>("grant_id")?.is_some() {
            object.insert("selfRegistered".into(), json!(true));
        }
    }
    Ok(v)
}

/// The kind a registration gets (ADR-0218 §10 J3): what the person chose, otherwise §10 J4 applied to
/// the **stored** large picture — the one the server re-encoded and the person was shown, never the
/// client's word about it. `large` is the `media_json` entry of the large rendition.
pub(crate) fn resolve_kind(chosen: Option<Kind>, large: &Value) -> Result<Kind, Error> {
    if let Some(kind) = chosen {
        return Ok(kind);
    }
    let number = |key: &str| {
        large
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(Error::Invalid)
    };
    Ok(Kind::recommended(
        number("width")?,
        number("height")?,
        number("frameCount")?,
    ))
}
async fn draft_row(conn: &mut PgConnection, actor: Actor, id: Uuid) -> Result<PgRow, Error> {
    let row=sqlx::query("SELECT * FROM expression_draft WHERE workspace_id=$1 AND id=$2 AND creator=$3 AND approval_id IS NULL FOR UPDATE")
        .bind(actor.workspace).bind(id).bind(actor.member).fetch_optional(&mut *conn).await?.ok_or(Error::NotFound)?;
    Ok(row)
}
pub(crate) fn unexpired(row: &PgRow) -> Result<(), Error> {
    let expired: chrono::DateTime<chrono::Utc> = row.try_get("expires_at")?;
    if expired <= chrono::Utc::now() {
        Err(Error::Expired)
    } else {
        Ok(())
    }
}

pub async fn create_draft(
    pool: &PgPool,
    actor: Actor,
    meta: Metadata,
    origin: Origin,
    media: Option<Processed>,
    code: Option<&str>,
) -> Result<Value, Error> {
    create_draft_with(pool, actor, meta, origin, media, code, json!({})).await
}

/// [`create_draft`] with names and numbers of the caller's own added to the `expression.staged`
/// audit row (ADR-0218 D6: never bytes, a prompt or a link). The photo route records which
/// provider, branch and cut-out outcome produced the picture.
pub async fn create_draft_with(
    pool: &PgPool,
    actor: Actor,
    meta: Metadata,
    origin: Origin,
    media: Option<Processed>,
    code: Option<&str>,
    audit_extra: Value,
) -> Result<Value, Error> {
    meta.validate()?;
    // This direct API never accepts caller-supplied prompts or cards; a link's origin
    // is accepted only in its storable form (no query, credentials or fragment).
    if !crate::draft_origin_ok(&origin, media.is_some(), code) {
        return Err(Error::Invalid);
    }
    let code = code.map(str::to_owned);
    transaction(pool,actor,move|conn|Box::pin(async move {
        let (_,policy)=catalog(conn,actor.workspace).await?;
        can_add(conn,actor,&policy,meta.subject_member_id).await?;
        sweep_in_tx(conn,actor.workspace).await?;
        if live_drafts(conn,actor).await?>=LIVE_DRAFTS {return Err(Error::Quota);}
        let row=sqlx::query("INSERT INTO expression_draft(workspace_id,name,display_name,tags,subject_member_id,origin,creator,state,code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *")
            .bind(actor.workspace).bind(&meta.name).bind(&meta.display_name).bind(json!(meta.tags)).bind(meta.subject_member_id).bind(json!(origin)).bind(actor.member)
            .bind(if media.is_some(){"ready"}else{"manual_upload_required"}).bind(code.clone()).fetch_one(&mut *conn).await?;
        let id:Uuid=row.try_get("id")?;
        let sha=media.as_ref().map(|m|m.large.info.sha256.clone());
        if let Some(media)=media {put_images(conn,actor.workspace,id,Some(1),&media).await?;}
        // The reason code of a failed receive is recorded here as well: the TTL sweep
        // clears the draft's own `code` (ADR-0218 D6, `staged` carries the reason).
        crate::action::audit_staged(conn,actor.workspace,actor.member,id,&origin,code.as_deref(),sha.as_deref(),None,audit_extra).await?;
        draft_json(conn,&row).await
    })).await
}

pub async fn get_draft(pool: &PgPool, actor: Actor, id: Uuid) -> Result<Value, Error> {
    transaction(pool, actor, move |conn| {
        Box::pin(async move {
            // A candidate of an open approval (ADR-0186 v8) is read through its own
            // authorization: the proposing agent, or whoever may decide the card now.
            let row = match draft_row(conn, actor, id).await {
                Ok(row) => row,
                Err(Error::NotFound) => {
                    return crate::action::candidate_get_in_tx(conn, actor, id).await
                }
                Err(error) => return Err(error),
            };
            if row.try_get::<String, _>("state")? == "activated" {
                return Err(Error::NotFound);
            }
            unexpired(&row)?;
            draft_json(conn, &row).await
        })
    })
    .await
}

/// The caller's own **photo drafts** that are still alive (ADR-0218 §9 I1, #4992): what the photo
/// route made, newest first. It is the way back to a picture the route finished after the screen
/// that was waiting for it was gone — `GET /expression-drafts/{id}` needs an id nobody was left to
/// receive.
///
/// A draft is listed when it is the caller's, a direct one (no approval owns it), `ready`, not
/// expired, and its origin is `generated` with one of the sentences the photo route writes
/// ([`PHOTO_PROMPTS`]; the direct API accepts no other `generated` origin, `draft_origin_ok`). Every
/// item is what [`get_draft`] answers for it. At most [`LIVE_DRAFTS`] come back: a person holds no
/// more live drafts than that (D2), and the same bound is in the query, so the answer is bounded
/// however the rows came to be.
///
/// A plain read: the catalog row is not locked (unlike [`list`] it has no version to agree on),
/// nothing is written or swept — an expired row is simply not selected, and one that cannot be
/// shown any more is left out rather than failing the list — and the person is authorised by
/// [`transaction`] like every other read here.
pub async fn list_photo_drafts(pool: &PgPool, actor: Actor) -> Result<Vec<Value>, Error> {
    let sentences: Vec<String> = PHOTO_PROMPTS
        .iter()
        .map(|(_, sentence)| (*sentence).to_owned())
        .collect();
    transaction(pool, actor, move |conn| {
        Box::pin(async move {
            let rows = sqlx::query("SELECT * FROM expression_draft WHERE workspace_id=$1 AND creator=$2 AND approval_id IS NULL AND state='ready' AND expires_at>clock_timestamp() AND origin->>'kind'='generated' AND origin->>'prompt'=ANY($3) ORDER BY id DESC LIMIT $4")
                .bind(actor.workspace).bind(actor.member).bind(&sentences).bind(LIVE_DRAFTS)
                .fetch_all(&mut *conn).await?;
            let mut items = Vec::with_capacity(rows.len());
            for row in &rows {
                match draft_json(conn, row).await {
                    Ok(item) => items.push(item),
                    // A draft whose pictures are gone by now (it expired under a concurrent sweep
                    // between the select and here) is not one to show: it must not turn the whole
                    // list into a 404.
                    Err(Error::NotFound) => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(items)
        })
    })
    .await
}

pub async fn replace_draft(
    pool: &PgPool,
    actor: Actor,
    id: Uuid,
    media: Processed,
) -> Result<Value, Error> {
    transaction(pool,actor,move|conn|Box::pin(async move {
        let (_,policy)=catalog(conn,actor.workspace).await?;
        let row=draft_row(conn,actor,id).await?;
        if row.try_get::<String,_>("state")?=="activated" {return Err(Error::NotFound);}
        unexpired(&row)?;
        can_add(conn,actor,&policy,row.try_get("subject_member_id")?).await?;
        sqlx::query("DELETE FROM expression_draft_image WHERE workspace_id=$1 AND draft_id=$2").bind(actor.workspace).bind(id).execute(&mut *conn).await?;
        let row=sqlx::query("UPDATE expression_draft SET revision=revision+1,state='ready',code=NULL WHERE workspace_id=$1 AND id=$2 RETURNING *")
            .bind(actor.workspace).bind(id).fetch_one(&mut *conn).await?;
        put_images(conn,actor.workspace,id,Some(row.try_get("revision")?),&media).await?;
        draft_json(conn,&row).await
    })).await
}

/// What one change did to the pictures on screen: the one thing the detail notice says
/// (ADR-0218 §15 P2). Every caller of [`changed`] names one, so a plain `expression.changed`
/// can no longer go out without its detail, and the audit action is derived from the same
/// value so the two cannot drift apart.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Effect<'a> {
    /// Registered: these ids are new. Nothing on screen goes down.
    Created(&'a [Uuid]),
    /// Display name or tags changed. The picture's bytes cannot change
    /// (`expression_image_immutable`, migration 158), so nothing goes down; a picture that
    /// did change would have to be classed with [`Effect::Hidden`] (§15 P5-5).
    Edited(Uuid),
    /// Hidden by a report: this id must leave every screen at once.
    Hidden(Uuid),
    /// Put back by the reports desk (ADR-0241 D7). It may be drawn again, so nothing goes down.
    Restored(Uuid),
    /// Deleted: this id must leave every screen at once.
    Deleted(Uuid),
    /// The add policy changed. No picture is involved.
    PolicyChanged,
    /// Moved in or out of the picker with their set, or behind a newer edition (§23.4). The pictures stay as they are
    /// wherever they were already sent, so nothing goes down.
    Picker(&'a [Uuid]),
    /// The server's block list took these (§23.4): they leave every screen at once. Nobody in the workspace did it.
    Blocked(&'a [Uuid]),
    /// The block list let these go again. They may be drawn, so nothing goes down.
    Unblocked(&'a [Uuid]),
}

/// Most ids one detail notice carries (`ChangedDetail.expressionIds`, §12 L4: one set approval).
pub const DETAIL_MAX_IDS: usize = 40;

impl Effect<'_> {
    /// The audit action (`audit_log.action`), unchanged from before the detail notice existed.
    fn audit_action(&self) -> &'static str {
        match self {
            Effect::Created(_) => "expression.created",
            Effect::Edited(_) => "expression.edited",
            Effect::Hidden(_) => "expression.hidden",
            Effect::Restored(_) => "expression.restored",
            Effect::Deleted(_) => "expression.deleted",
            Effect::PolicyChanged => "expression.policy_changed",
            Effect::Picker(_) => "expression.picker_changed",
            Effect::Blocked(_) => "expression.sticker_blocked",
            Effect::Unblocked(_) => "expression.sticker_unblocked",
        }
    }
    /// The detail notice's `action` word (`ChangedDetail.action`). The clients know five words, and a picture that is
    /// back is to them one that changed: they read it again and take nothing down.
    fn notice_action(&self) -> &'static str {
        match self {
            Effect::Created(_) => "created",
            Effect::Edited(_) | Effect::Restored(_) | Effect::Picker(_) | Effect::Unblocked(_) => {
                "edited"
            }
            Effect::Hidden(_) | Effect::Blocked(_) => "hidden",
            Effect::Deleted(_) => "deleted",
            Effect::PolicyChanged => "policy_changed",
        }
    }
    fn ids(&self) -> Vec<Uuid> {
        match self {
            Effect::Created(ids)
            | Effect::Picker(ids)
            | Effect::Blocked(ids)
            | Effect::Unblocked(ids) => ids.to_vec(),
            Effect::Edited(id)
            | Effect::Hidden(id)
            | Effect::Restored(id)
            | Effect::Deleted(id) => vec![*id],
            Effect::PolicyChanged => Vec::new(),
        }
    }
}

/// The `data` of the detail notice, or `None` when it cannot be written as the contract allows
/// (`created` with no id, more than [`DETAIL_MAX_IDS`] ids): then only the plain notice goes out
/// and every client takes everything down, which is the safe side (§15 P4). Nothing but ids, the
/// action and the version travels: no name, no report, no picture.
pub(crate) fn detail_data(workspace: Uuid, version: i64, effect: &Effect<'_>) -> Option<Value> {
    let ids = effect.ids();
    let bounded = match effect {
        Effect::PolicyChanged => ids.is_empty(),
        _ => !ids.is_empty() && ids.len() <= DETAIL_MAX_IDS,
    };
    bounded.then(|| {
        json!({
            "type": "expression.changed.detail",
            "workspaceId": workspace,
            "version": version.to_string(),
            "action": effect.notice_action(),
            "expressionIds": ids,
        })
    })
}

pub(crate) async fn changed(
    conn: &mut PgConnection,
    actor: Actor,
    id: Uuid,
    extra: Option<Value>,
    effect: Effect<'_>,
) -> Result<i64, Error> {
    changed_each(conn, actor, &[(id, extra)], effect).await
}

/// [`changed`] for one decision that changes **several** expressions at once (ADR-0218 §12 L6.3: one
/// set approval registers up to 40): ONE catalogue version, ONE detail notice naming every id of the
/// `effect` and ONE plain notice, but one audit row per entry of `audits` (`expression.created` for
/// each registered picture, §12 L8-5). With a single entry this is exactly [`changed`], in the same
/// order (version, audit, detail notice, plain notice), so the notices an old client reads do not move.
pub(crate) async fn changed_each(
    conn: &mut PgConnection,
    actor: Actor,
    audits: &[(Uuid, Option<Value>)],
    effect: Effect<'_>,
) -> Result<i64, Error> {
    changed_by(conn, actor.workspace, Some(actor.member), audits, effect).await
}

/// [`changed_each`] where nobody in the workspace may have made the change (`by: None`).
pub(crate) async fn changed_by(
    conn: &mut PgConnection,
    workspace: Uuid,
    by: Option<Uuid>,
    audits: &[(Uuid, Option<Value>)],
    effect: Effect<'_>,
) -> Result<i64, Error> {
    let v: i64 = sqlx::query_scalar(
        "UPDATE expression_catalog SET version=version+1 WHERE workspace_id=$1 RETURNING version",
    )
    .bind(workspace)
    .fetch_one(&mut *conn)
    .await?;
    for (id, extra) in audits {
        let entry = AuditEntry::new(workspace, effect.audit_action());
        // Only a report hides an expression, so whoever hid it is whoever reported it, and a report names nobody
        // outside `moderation_reporter` (ADR-0241 D4).
        // A block is the server's own act and names nobody either.
        let entry = match (effect, by) {
            (Effect::Hidden(_), _) | (_, None) => entry,
            (_, Some(member)) => entry.by(member),
        };
        write_audit(
            conn,
            &entry
                .target("expression", *id)
                .with_schema("momo.expression.changed.v1", {
                    // Ids, a closed origin summary, a hash prefix, the approval: never bytes,
                    // a prompt or an original link (ADR-0218 D6).
                    let mut detail = json!({"version":v.to_string()});
                    if let (Some(Value::Object(more)), Some(object)) =
                        (extra.clone(), detail.as_object_mut())
                    {
                        object.extend(more);
                    }
                    detail
                }),
        )
        .await?;
    }
    let channel = format!("expressions:ws{}", workspace.to_string().to_uppercase());
    // The detail goes out FIRST (a lower `outbox.id`, same tx, same connection), then the plain
    // notice, whose bytes are exactly what they were before the detail existed: the old web, desktop
    // and phone read only that one (§15 P3). The idempotency key is its own: the same key as the plain
    // notice would make Centrifugo's idempotency cache drop whichever is published second.
    if let Some(data) = detail_data(workspace, v, &effect) {
        let detail = BroadcastPayload {
            channel: channel.clone(),
            data,
            version: None,
            idempotency_key: Some(format!("expression-detail:{}:{v}", workspace)),
        };
        emit_outbox(
            &mut *conn,
            workspace,
            OutboxKind::Broadcast,
            "publish",
            &json!(detail),
            Some(workspace),
        )
        .await?;
    }
    let payload = BroadcastPayload {
        channel,
        data: json!({"type":"expression.changed","workspaceId":workspace,"version":v.to_string()}),
        version: None,
        idempotency_key: Some(format!("expression:{}:{v}", workspace)),
    };
    emit_outbox(
        &mut *conn,
        workspace,
        OutboxKind::Broadcast,
        "publish",
        &json!(payload),
        Some(workspace),
    )
    .await?;
    Ok(v)
}

/// Where the pictures of a registration come from.
pub(crate) enum Pixels<'a> {
    /// The draft with the same id, copied row by row.
    Draft,
    /// What the decoder just made.
    Made(&'a Processed),
}

pub(crate) struct NewExpression<'a> {
    pub id: Uuid,
    pub meta: Metadata,
    pub origin: Value,
    pub source_attachment: Option<Uuid>,
    /// What the person chose; otherwise §10 J4 on `large`.
    pub kind: Option<Kind>,
    /// The large picture as `media_json` says it.
    pub large: Value,
    pub pixels: Pixels<'a>,
    pub audit: Option<Value>,
}

/// The inside of a person's registration, for a draft they confirmed and for a picture of a set alike: the name rule, the
/// permanent name, the workspace's 1,000 and the kind, then the row, its pictures and the change notices. The caller holds
/// the catalogue lock and has proved [`can_add`]. The answer is the `Mutation` receipt.
pub(crate) async fn register_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    new: NewExpression<'_>,
) -> Result<Value, Error> {
    let ws = actor.workspace;
    let NewExpression { id, meta, .. } = new;
    meta.validate()?;
    let reserved: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM expression WHERE workspace_id=$1 AND name=$2)",
    )
    .bind(ws)
    .bind(&meta.name)
    .fetch_one(&mut *conn)
    .await?;
    if reserved {
        return Err(Error::NameReserved);
    }
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM expression WHERE workspace_id=$1 AND status <> 'deleted'",
    )
    .bind(ws)
    .fetch_one(&mut *conn)
    .await?;
    if n >= QUOTA {
        return Err(Error::Quota);
    }
    // The kind is decided here, at the one door a person registers through (§10 J3).
    let kind = resolve_kind(new.kind, &new.large)?;
    let v = changed(conn, actor, id, new.audit, Effect::Created(&[id])).await?;
    let row = sqlx::query("INSERT INTO expression(workspace_id,id,name,display_name,tags,subject_member_id,origin,created_by,version,origin_source_attachment_id,kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *")
        .bind(ws)
        .bind(id)
        .bind(meta.name)
        .bind(meta.display_name)
        .bind(json!(meta.tags))
        .bind(meta.subject_member_id)
        .bind(new.origin)
        .bind(actor.member)
        .bind(v)
        .bind(new.source_attachment)
        .bind(kind.as_str())
        .fetch_one(&mut *conn)
        .await?;
    match new.pixels {
        Pixels::Draft => {
            sqlx::query("INSERT INTO expression_image(workspace_id,expression_id,variant,mime,bytes,sha256,width,height,frame_count,duration_ms) SELECT workspace_id,draft_id,variant,mime,bytes,sha256,width,height,frame_count,duration_ms FROM expression_draft_image WHERE workspace_id=$1 AND draft_id=$2")
                .bind(ws)
                .bind(id)
                .execute(&mut *conn)
                .await?;
        }
        Pixels::Made(media) => put_images(conn, ws, id, None, media).await?,
    }
    Ok(
        json!({"workspaceId":ws,"version":v.to_string(),"expression":expression_json(conn,&row).await?}),
    )
}

pub async fn activate(pool: &PgPool, actor: Actor, choice: Choice) -> Result<Value, Error> {
    let revision = version(&choice.revision)?;
    if !hash(&choice.sha256) {
        return Err(Error::Invalid);
    }
    transaction(pool,actor,move|conn|Box::pin(async move {
        let (_,policy)=catalog(conn,actor.workspace).await?;
        let row=draft_row(conn,actor,choice.draft_id).await?;
        let meta=metadata(&row)?;
        can_add(conn,actor,&policy,meta.subject_member_id).await?;
        if row.try_get::<String,_>("state")?=="activated" {
            if row.try_get::<Option<Uuid>,_>("submitted_by")?==Some(actor.member)
                && row.try_get::<Option<i64>,_>("submitted_revision")?==Some(revision)
                && row.try_get::<Option<String>,_>("submitted_sha256")?.as_deref()==Some(&choice.sha256) {
                return Ok(row.try_get("receipt")?);
            } return Err(Error::Stale);
        }
        unexpired(&row)?;
        if row.try_get::<String,_>("state")?!="ready" || row.try_get::<i64,_>("revision")?!=revision {return Err(Error::Stale);}
        let media=media_json(conn,actor.workspace,choice.draft_id,true).await?;
        if media["large"]["sha256"].as_str()!=Some(&choice.sha256) {return Err(Error::Stale);}
        let id=choice.draft_id;
        let receipt=register_in_tx(conn,actor,NewExpression{id,meta,origin:row.try_get("origin")?,source_attachment:row.try_get("origin_source_attachment_id")?,
            kind:choice.kind,large:media["large"].clone(),pixels:Pixels::Draft,audit:None}).await?;
        sqlx::query("DELETE FROM expression_draft_image WHERE workspace_id=$1 AND draft_id=$2").bind(actor.workspace).bind(id).execute(&mut *conn).await?;
        sqlx::query("UPDATE expression_draft SET state='activated',submitted_by=$3,submitted_revision=$4,submitted_sha256=$5,receipt=$6 WHERE workspace_id=$1 AND id=$2")
            .bind(actor.workspace).bind(id).bind(actor.member).bind(revision).bind(choice.sha256).bind(&receipt).execute(&mut *conn).await?;
        Ok(receipt)
    })).await
}

pub async fn list(pool: &PgPool, actor: Actor, since: Option<String>) -> Result<Value, Error> {
    list_with(pool, actor, since, false, &StickerBlocks::default()).await
}

/// [`list`] with the agent keys of §19 Y2.5 when `agent_keys` (see [`expression_json_keyed`]), and without the pictures
/// in `blocks`: a full list leaves them out, a list of changes says `hidden` (§23.4).
pub async fn list_with(
    pool: &PgPool,
    actor: Actor,
    since: Option<String>,
    agent_keys: bool,
    blocks: &StickerBlocks,
) -> Result<Value, Error> {
    let blocks = blocks.clone();
    let since = since.map(|s| version(&s)).transpose()?;
    transaction(pool,actor,move|conn|Box::pin(async move {
        // Every writer holds this same lock: catalog/items/media share a snapshot
        // even under READ COMMITTED and racing hide/delete/policy operations.
        let (v,policy)=catalog(conn,actor.workspace).await?;
        let mut reset=since.is_none() || since.is_some_and(|s|s>v);
        let mut rows = Vec::new();
        if let Some(base) = since.filter(|_| !reset) {
            rows = sqlx::query(&format!(
                "SELECT e.*, {} AS blocked FROM expression e WHERE e.workspace_id=$1 AND e.version>$2 \
                 ORDER BY e.version,e.id LIMIT 1001", blocked_expression_sql(3)))
                .bind(actor.workspace).bind(base).bind(blocks.keys()).fetch_all(&mut *conn).await?;
            reset = rows.len() > 1000;
        }
        if reset {
            rows = sqlx::query(&format!(
                "SELECT e.*, false AS blocked FROM expression e WHERE e.workspace_id=$1 AND e.status='active' \
                 AND NOT {} ORDER BY e.name,e.id LIMIT 1000", blocked_expression_sql(2)))
                .bind(actor.workspace).bind(blocks.keys()).fetch_all(&mut *conn).await?;
        }
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(expression_json_keyed(conn, &row, agent_keys, row.try_get("blocked")?).await?);
        }
        Ok(json!({"workspaceId":actor.workspace,"version":v.to_string(),"baseVersion":if reset {None}else{since.map(|s|s.to_string())},"reset":reset,"addPolicy":policy,"items":items}))
    })).await
}

pub async fn mutate(
    pool: &PgPool,
    actor: Actor,
    id: Uuid,
    patch: Option<Patch>,
) -> Result<Value, Error> {
    mutate_with(pool, actor, id, patch, false, &StickerBlocks::default()).await
}

/// The expression a person is about to change, and the version the catalogue stands at. The catalogue is locked first:
/// every change of the list takes its locks in this order.
async fn locked_expression(
    conn: &mut PgConnection,
    actor: Actor,
    id: Uuid,
    blocks: &StickerBlocks,
) -> Result<(i64, Member, PgRow), Error> {
    let (version, _) = catalog(conn, actor.workspace).await?;
    let member = authorize(conn, actor).await?;
    if !member.human {
        return Err(Error::Role);
    }
    let row = sqlx::query(&format!("SELECT e.*, {} AS blocked FROM expression e WHERE e.workspace_id=$1 AND e.id=$2 FOR UPDATE OF e", blocked_expression_sql(3)))
        .bind(actor.workspace)
        .bind(id)
        .bind(blocks.keys())
        .fetch_optional(&mut *conn)
        .await?
        .ok_or(Error::NotFound)?;
    Ok((version, member, row))
}

/// [`mutate`] with the agent keys of §19 Y2.5 in its answer when `agent_keys`.
pub async fn mutate_with(
    pool: &PgPool,
    actor: Actor,
    id: Uuid,
    patch: Option<Patch>,
    agent_keys: bool,
    blocks: &StickerBlocks,
) -> Result<Value, Error> {
    let blocks = blocks.clone();
    if let Some(p) = &patch {
        p.validate()?;
    }
    transaction(pool,actor,move|conn|Box::pin(async move {
        let (old_v,member,row)=locked_expression(conn,actor,id,&blocks).await?;
        let blocked = row.try_get("blocked")?;
        if row.try_get::<Uuid,_>("created_by")?!=actor.member && !member.admin() {return Err(Error::Role);}
        let status:String=row.try_get("status")?;
        let (row,v)=if let Some(patch)=patch {
            if status!="active" {return Err(Error::NotFound);}
            let v=changed(conn,actor,id,None,Effect::Edited(id)).await?;
            let meta=metadata(&row)?;
            let display=patch.display_name.unwrap_or(meta.display_name);
            let tags=patch.tags.unwrap_or(meta.tags);
            let row=sqlx::query("UPDATE expression SET display_name=$3,tags=$4,version=$5 WHERE workspace_id=$1 AND id=$2 RETURNING *")
                .bind(actor.workspace).bind(id).bind(display).bind(json!(tags)).bind(v).fetch_one(&mut *conn).await?;
            (row,v)
        }else if status!="deleted" {
            delete_locked(conn,actor,id).await?
        }else{(row,old_v)};
        Ok(json!({"workspaceId":actor.workspace,"version":v.to_string(),"expression":expression_json_keyed(conn,&row,agent_keys,blocked).await?}))
    })).await
}

/// Delete the expression that [`locked_expression`] holds: its pictures go, its name stays taken.
async fn delete_locked(
    conn: &mut PgConnection,
    actor: Actor,
    id: Uuid,
) -> Result<(PgRow, i64), Error> {
    let version = changed(conn, actor, id, None, Effect::Deleted(id)).await?;
    let row = sqlx::query(
        "UPDATE expression SET status='deleted',version=$3,deleted_at=clock_timestamp() \
          WHERE workspace_id=$1 AND id=$2 RETURNING *",
    )
    .bind(actor.workspace)
    .bind(id)
    .bind(version)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM expression_image WHERE workspace_id=$1 AND expression_id=$2")
        .bind(actor.workspace)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    Ok((row, version))
}

/// What the reports desk does to a reported picture (ADR-0241 D7, #8175).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeskChange {
    /// Back for everybody. The database takes it only in the transaction that writes the desk's `restore_expression`.
    Restore,
    Delete,
}

/// The catalogue's lock, for a change that is decided somewhere else first. A report takes the catalogue before the case,
/// so the desk does too, and calls this before it asks about the case.
pub async fn lock_catalog_for_desk_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
) -> Result<(), Error> {
    sqlx::query("SELECT set_config('app.expression_member_id',$1,true)")
        .bind(actor.member.to_string())
        .execute(&mut *conn)
        .await?;
    catalog(conn, actor.workspace).await?;
    Ok(())
}

/// The change itself, after `momo_db::moderation::close_case_in_tx` said yes in the same transaction. A picture that is
/// already the way it should be stays so, without a second notice: two cases may be about the same one.
pub async fn change_from_desk_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    id: Uuid,
    change: DeskChange,
) -> Result<(), Error> {
    let (_, member, row) = locked_expression(conn, actor, id, &StickerBlocks::default()).await?;
    if !member.admin() {
        return Err(Error::Role);
    }
    let status: String = row.try_get("status")?;
    match (change, status.as_str()) {
        (DeskChange::Restore, "hidden") => {
            let version = changed(conn, actor, id, None, Effect::Restored(id)).await?;
            sqlx::query(
                "UPDATE expression SET status='active',version=$3,hidden_at=NULL \
                  WHERE workspace_id=$1 AND id=$2",
            )
            .bind(actor.workspace)
            .bind(id)
            .bind(version)
            .execute(&mut *conn)
            .await?;
        }
        (DeskChange::Restore, "active") | (DeskChange::Delete, "deleted") => {}
        (DeskChange::Restore, _) => return Err(Error::NotFound),
        (DeskChange::Delete, _) => {
            delete_locked(conn, actor, id).await?;
        }
    }
    Ok(())
}

/// What a report of an expression leaves to its caller.
pub struct Reported {
    /// For the person who reported it.
    pub answer: Value,
    /// Who may see the case. For notices only, never for the answer (`momo_db::moderation::FiledReport::viewers`).
    pub viewers: Vec<Uuid>,
}

/// Report one expression as the person who asks, inside [`transaction`] (ADR-0241 D1, #8175). `people` and `unknown` are
/// what the caller found out about who had it made.
///
/// A report still hides the picture from the whole team at once, and the answer is the one it always was. New are the
/// case it opens, who is to be told about it and the day's limit.
#[allow(clippy::too_many_arguments)]
pub async fn report_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    id: Uuid,
    report: &Report,
    people: &[Uuid],
    unknown: bool,
    agent_keys: bool,
    blocks: &StickerBlocks,
) -> Result<Reported, Error> {
    report.validate()?;
    let (mut version, _, mut row) = locked_expression(conn, actor, id, blocks).await?;
    let blocked = row.try_get("blocked")?;
    let filed = file_report_in_tx(
        conn,
        actor.workspace,
        NewReport {
            target: ReportTarget::Expression(id),
            reason: &report.reason,
            note: report.detail.as_deref(),
            entangled: people,
            unknown,
            card_words: &[],
        },
    )
    .await?;
    match filed.outcome {
        ReportOutcome::Sent | ReportOutcome::NoViewer => {}
        ReportOutcome::OverLimit => return Err(Error::TooManyReports),
        ReportOutcome::NotFound | ReportOutcome::Own => return Err(Error::NotFound),
    }
    if filed.hide_expression && row.try_get::<String, _>("status")? == "active" {
        version = changed(conn, actor, id, None, Effect::Hidden(id)).await?;
        row = sqlx::query(
            "UPDATE expression SET status='hidden',version=$3,hidden_at=clock_timestamp() \
              WHERE workspace_id=$1 AND id=$2 RETURNING *",
        )
        .bind(actor.workspace)
        .bind(id)
        .bind(version)
        .fetch_one(&mut *conn)
        .await?;
    }
    Ok(Reported {
        answer: json!({"workspaceId":actor.workspace,"version":version.to_string(),"expression":expression_json_keyed(conn,&row,agent_keys,blocked).await?}),
        viewers: filed.viewers,
    })
}

pub async fn image(
    pool: &PgPool,
    actor: Actor,
    id: Uuid,
    variant: String,
    sha: String,
    draft: bool,
    blocks: &StickerBlocks,
) -> Result<Rendition, Error> {
    let blocks = blocks.clone();
    // `still` (ADR-0218 §20 Z2-5) goes through the same authorization as every size; an expression
    // that has none answers the same 404 as a hidden one or a wrong sha.
    if !["small", "large", "thumb", "still"].contains(&variant.as_str()) || !hash(&sha) {
        return Err(Error::NotFound);
    }
    transaction(pool,actor,move|conn|Box::pin(async move {
        if draft {
            let row=match draft_row(conn,actor,id).await {
                Ok(row)=>row,
                // A candidate of an open approval: its own authorization, same pinned bytes.
                Err(Error::NotFound)=>return crate::action::candidate_image_in_tx(conn,actor,id,&variant,&sha).await,
                Err(error)=>return Err(error),
            };
            if row.try_get::<String,_>("state")?!="ready" || unexpired(&row).is_err() {return Err(Error::NotFound);}
        }else{
            sqlx::query(&format!(
                "SELECT e.id FROM expression e WHERE e.workspace_id=$1 AND e.id=$2 \
                 AND e.status='active' AND NOT {} FOR SHARE OF e", blocked_expression_sql(3)))
                .bind(actor.workspace).bind(id).bind(blocks.keys()).fetch_optional(&mut *conn).await?.ok_or(Error::NotFound)?;
        }
        let sql=if draft {"SELECT * FROM expression_draft_image WHERE workspace_id=$1 AND draft_id=$2 AND variant=$3 AND sha256=$4"}
            else {"SELECT * FROM expression_image WHERE workspace_id=$1 AND expression_id=$2 AND variant=$3 AND sha256=$4"};
        let row=sqlx::query(sql).bind(actor.workspace).bind(id).bind(variant).bind(sha).fetch_optional(&mut *conn).await?.ok_or(Error::NotFound)?;
        let data:Vec<u8>=row.try_get("bytes")?;
        Ok(Rendition {info:crate::ImageInfo{mime:row.try_get("mime")?,sha256:row.try_get("sha256")?,bytes:data.len(),width:row.try_get::<i32,_>("width")? as u32,height:row.try_get::<i32,_>("height")? as u32,
            frame_count:row.try_get::<i32,_>("frame_count")? as u32,duration_ms:row.try_get::<i32,_>("duration_ms")? as u32},data})
    })).await
}

/// Operator-only setting entry point; no public policy API in v1.
pub async fn set_policy(pool: &PgPool, actor: Actor, policy: String) -> Result<(), Error> {
    if !["members", "admins"].contains(&policy.as_str()) {
        return Err(Error::Invalid);
    }
    transaction(pool, actor, move |conn| {
        Box::pin(async move {
            let (_, old) = catalog(conn, actor.workspace).await?;
            if !authorize(conn, actor).await?.admin() {
                return Err(Error::Role);
            }
            if old != policy {
                sqlx::query("UPDATE expression_catalog SET add_policy=$2 WHERE workspace_id=$1")
                    .bind(actor.workspace)
                    .bind(policy)
                    .execute(&mut *conn)
                    .await?;
                changed(conn, actor, actor.workspace, None, Effect::PolicyChanged).await?;
            }
            Ok(())
        })
    })
    .await
}

pub async fn attachment_source(
    pool: &PgPool,
    actor: Actor,
    channel: Uuid,
    attachment: Uuid,
) -> Result<String, Error> {
    transaction(pool,actor,move|conn|Box::pin(async move {
        let row=sqlx::query("SELECT a.drive_file_id FROM attachment a JOIN channel c ON (c.workspace_id,c.id)=(a.workspace_id,a.channel_id) JOIN message m ON (m.workspace_id,m.id)=(a.workspace_id,a.message_id) JOIN membership cm ON cm.channel_id=a.channel_id AND cm.member_id=$4 AND cm.workspace_id=a.workspace_id WHERE a.workspace_id=$1 AND a.id=$2 AND a.channel_id=$3 AND a.uploader_member_id=$4 AND a.status='complete' AND a.drive_file_id IS NOT NULL AND a.size_bytes BETWEEN 1 AND $5 AND m.author_member_id=$4 AND m.state<>'deleted' AND m.deleted_at IS NULL AND c.archived_at IS NULL AND cm.left_at IS NULL")
            .bind(actor.workspace).bind(attachment).bind(channel).bind(actor.member).bind(crate::INPUT_BYTES as i64).fetch_optional(&mut *conn).await?.ok_or(Error::NotFound)?;
        Ok(row.try_get("drive_file_id")?)
    })).await
}

#[cfg(test)]
mod detail_notice_tests {
    //! ADR-0218 §15 P2: what the detail notice says, and the one rule that keeps the audit word and the
    //! notice word from drifting (both come from the same [`Effect`]).
    use super::*;

    const WS: Uuid = Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0001);
    fn id(n: u128) -> Uuid {
        Uuid::from_u128(0x1000_0000_0000_4000_8000_0000_0000_0000 + n)
    }

    #[test]
    fn the_notice_carries_the_version_the_action_and_ids_and_nothing_else() {
        let one = id(1);
        let data = detail_data(WS, 7, &Effect::Hidden(one)).expect("a hide is writable");
        assert_eq!(
            data,
            json!({
                "type": "expression.changed.detail",
                "workspaceId": WS,
                "version": "7",
                "action": "hidden",
                "expressionIds": [one],
            })
        );
        let keys: Vec<&str> = data
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys.len(),
            5,
            "no name, reason or picture rides along: {keys:?}"
        );
    }

    #[test]
    fn every_effect_names_its_own_action_and_ids() {
        let (a, b) = (id(1), id(2));
        let created = [a, b];
        let cases: [(Effect<'_>, &str, &str, Vec<Uuid>); 5] = [
            (
                Effect::Created(&created),
                "created",
                "expression.created",
                vec![a, b],
            ),
            (Effect::Edited(a), "edited", "expression.edited", vec![a]),
            (Effect::Hidden(a), "hidden", "expression.hidden", vec![a]),
            (Effect::Deleted(a), "deleted", "expression.deleted", vec![a]),
            (
                Effect::PolicyChanged,
                "policy_changed",
                "expression.policy_changed",
                vec![],
            ),
        ];
        for (effect, notice, audit, ids) in cases {
            assert_eq!(effect.notice_action(), notice);
            assert_eq!(
                effect.audit_action(),
                audit,
                "the audit word is what it always was"
            );
            assert_eq!(effect.ids(), ids);
        }
    }

    #[test]
    fn a_notice_the_contract_would_refuse_is_not_written() {
        // `created` with no id, or more than one set approval's worth: the plain notice alone goes out and every
        // client takes everything down (the safe side).
        assert!(detail_data(WS, 1, &Effect::Created(&[])).is_none());
        let forty: Vec<Uuid> = (0..DETAIL_MAX_IDS as u128).map(id).collect();
        assert!(detail_data(WS, 1, &Effect::Created(&forty)).is_some());
        let forty_one: Vec<Uuid> = (0..=DETAIL_MAX_IDS as u128).map(id).collect();
        assert!(detail_data(WS, 1, &Effect::Created(&forty_one)).is_none());
        // A policy change has no id; the contract wants the list empty.
        let policy = detail_data(WS, 1, &Effect::PolicyChanged).unwrap();
        assert_eq!(policy["expressionIds"], json!([]));
    }
}
