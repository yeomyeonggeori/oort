//! A sticker set in one workspace (ADR-0218 §23.2–23.4, #8090): the checks one picture passes, its registration, moving a set
//! in or out of the picker, and bringing a workspace up to the server's block list.
//!
//! A picture of a set is registered like one a person uploaded: [`crate::store::register_in_tx`]. What is here is the link
//! to the set beside it. Nothing here makes a request or decodes; the caller does both with no transaction open.

use std::collections::BTreeMap;

use momo_db::stickers::StickerBlocks;
use momo_db::{with_tenant_tx_prelude, PgConnection, PgPool};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::media::Processed;
use crate::stickers::Item;
use crate::store::{
    can_add, catalog, changed_by, register_in_tx, Actor, Effect, NewExpression, Pixels,
    DETAIL_MAX_IDS,
};
use crate::{adder_in_tx, Error, Origin, QUOTA};

/// Where one picture of a set stands in a workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Nothing is in its way.
    Open,
    /// This edition of it is here already.
    Here,
    /// Somebody deleted it here, this edition or an earlier one: it does not come back (§23.4).
    Deleted,
    /// Its name belongs to another picture, to a hidden one or to one that was deleted.
    NameTaken,
    Blocked,
    /// The workspace holds its 1,000.
    Full,
    /// The set was taken out of the picker while it was being added.
    TakenOut,
}

/// May this person add, and where does the picture stand? Takes the catalogue lock, so in the transaction that registers
/// the answer holds until it commits. Permission is refused as an [`Error::Role`].
pub async fn standing_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    blocks: &StickerBlocks,
    set: &str,
    item: &Item,
) -> Result<Standing, Error> {
    let ws = actor.workspace;
    let (_, policy) = catalog(conn, ws).await?;
    can_add(conn, actor, &policy, None).await?;
    if blocks.contains(set, item.no) {
        return Ok(Standing::Blocked);
    }
    let (shown, rev): (Option<bool>, Option<String>) = sqlx::query_as(
        "SELECT p.in_picker, c.stickers_blocked_rev FROM expression_catalog c \
         LEFT JOIN expression_pack p ON p.workspace_id=c.workspace_id AND p.pack_id=$2 \
         WHERE c.workspace_id=$1",
    )
    .bind(ws)
    .bind(set)
    .fetch_one(&mut *conn)
    .await?;
    if synced_blocks(rev).contains(set, item.no) {
        return Ok(Standing::Blocked);
    }
    if shown == Some(false) {
        return Ok(Standing::TakenOut);
    }
    // The link first: on a second press the name is taken by this very picture.
    let editions: Vec<(i32, String)> = sqlx::query_as(
        "SELECT i.item_rev, e.status FROM expression_pack_item i \
           JOIN expression e ON e.workspace_id = i.workspace_id AND e.id = i.expression_id \
          WHERE i.workspace_id = $1 AND i.pack_id = $2 AND i.item_no = $3",
    )
    .bind(ws)
    .bind(set)
    .bind(item.no)
    .fetch_all(&mut *conn)
    .await?;
    // An old edition somebody cleared away says nothing about the one that is here.
    if editions
        .iter()
        .any(|(rev, status)| *rev >= item.rev && status != "deleted")
    {
        return Ok(Standing::Here);
    }
    if editions.iter().any(|(_, status)| status == "deleted") {
        return Ok(Standing::Deleted);
    }
    let (taken, held): (bool, i64) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM expression WHERE workspace_id = $1 AND name = $2), \
                (SELECT count(*) FROM expression WHERE workspace_id = $1 AND status <> 'deleted')",
    )
    .bind(ws)
    .bind(&item.name)
    .fetch_one(&mut *conn)
    .await?;
    Ok(if taken {
        Standing::NameTaken
    } else if held >= QUOTA {
        Standing::Full
    } else {
        Standing::Open
    })
}

/// Register one picture and link it, in this transaction and with no draft. [`Standing::Open`] means it was registered;
/// any other answer wrote nothing. `address` is where the bytes came from.
pub async fn add_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    blocks: &StickerBlocks,
    set: &str,
    item: &Item,
    address: &str,
    media: &Processed,
) -> Result<Standing, Error> {
    let standing = standing_in_tx(conn, actor, blocks, set, item).await?;
    if standing != Standing::Open {
        return Ok(standing);
    }
    let ws = actor.workspace;
    let id = Uuid::new_v4();
    let about =
        json!({"pack_id": set, "item_no": item.no, "item_rev": item.rev, "origin_kind": "url"});
    register_in_tx(
        conn,
        actor,
        NewExpression {
            id,
            meta: item.metadata(),
            origin: json!(Origin::url(address)),
            source_attachment: None,
            kind: None,
            large: json!(media.large.info),
            pixels: Pixels::Made(media),
            audit: Some(about.clone()),
        },
    )
    .await?;
    sqlx::query(
        "INSERT INTO expression_pack(workspace_id, pack_id, added_by) VALUES ($1, $2, $3) \
         ON CONFLICT (workspace_id, pack_id) DO NOTHING",
    )
    .bind(ws)
    .bind(set)
    .bind(actor.member)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO expression_pack_item(workspace_id, pack_id, item_no, item_rev, expression_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(ws)
    .bind(set)
    .bind(item.no)
    .bind(item.rev)
    .bind(id)
    .execute(&mut *conn)
    .await?;
    // The edition before this one leaves the picker only now that the new one is in (§23.4).
    let before: Vec<Uuid> = sqlx::query_scalar(
        "SELECT e.id FROM expression_pack_item i \
           JOIN expression e ON e.workspace_id = i.workspace_id AND e.id = i.expression_id \
          WHERE i.workspace_id = $1 AND i.pack_id = $2 AND i.item_no = $3 AND i.item_rev < $4 \
            AND e.status = 'active' ORDER BY e.id",
    )
    .bind(ws)
    .bind(set)
    .bind(item.no)
    .bind(item.rev)
    .fetch_all(&mut *conn)
    .await?;
    touch(
        conn,
        ws,
        Some(actor.member),
        &before,
        |ids| Effect::Picker(ids),
        &about,
    )
    .await?;
    Ok(Standing::Open)
}

/// Raise the version of these pictures and say so, without changing what their rows are. One version for every
/// [`DETAIL_MAX_IDS`]: a longer notice would name nobody and every screen would drop every picture (§15 P4).
async fn touch(
    conn: &mut PgConnection,
    workspace: Uuid,
    by: Option<Uuid>,
    ids: &[Uuid],
    effect: impl for<'a> Fn(&'a [Uuid]) -> Effect<'a>,
    about: &Value,
) -> Result<(), Error> {
    for some in ids.chunks(DETAIL_MAX_IDS) {
        let audits: Vec<(Uuid, Option<Value>)> =
            some.iter().map(|id| (*id, Some(about.clone()))).collect();
        let version = changed_by(conn, workspace, by, &audits, effect(some)).await?;
        sqlx::query("UPDATE expression SET version = $3 WHERE workspace_id = $1 AND id = ANY($2)")
            .bind(workspace)
            .bind(some)
            .bind(version)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Show a set in the picker or take it out (§23.4). Its pictures stay. The same people who may add may do it. `false`
/// when it already was that way; [`Error::NotFound`] for a set this workspace never added.
pub async fn set_picker_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
    set: &str,
    shown: bool,
) -> Result<bool, Error> {
    let ws = actor.workspace;
    let (_, policy) = catalog(conn, ws).await?;
    can_add(conn, actor, &policy, None).await?;
    let now: bool = sqlx::query_scalar(
        "SELECT in_picker FROM expression_pack WHERE workspace_id = $1 AND pack_id = $2 FOR UPDATE",
    )
    .bind(ws)
    .bind(set)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(Error::NotFound)?;
    if now == shown {
        return Ok(false);
    }
    sqlx::query(
        "UPDATE expression_pack SET in_picker = $3, changed_at = clock_timestamp() \
          WHERE workspace_id = $1 AND pack_id = $2",
    )
    .bind(ws)
    .bind(set)
    .bind(shown)
    .execute(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT e.id FROM expression_pack_item i \
           JOIN expression e ON e.workspace_id = i.workspace_id AND e.id = i.expression_id \
          WHERE i.workspace_id = $1 AND i.pack_id = $2 AND e.status = 'active' ORDER BY e.id",
    )
    .bind(ws)
    .bind(set)
    .fetch_all(&mut *conn)
    .await?;
    touch(
        conn,
        ws,
        Some(actor.member),
        &ids,
        |ids| Effect::Picker(ids),
        &json!({"pack_id": set, "in_picker": shown}),
    )
    .await?;
    Ok(true)
}

fn synced_blocks(rev: Option<String>) -> StickerBlocks {
    StickerBlocks::parse(rev.as_deref().unwrap_or_default()).0
}

/// 거래를 열 때 잠근 멤버가 손님인지 확인하면서 이 공간의 차단 목록도 함께 읽어요.
pub async fn non_guest_blocks_in_tx(
    conn: &mut PgConnection,
    actor: Actor,
) -> Result<StickerBlocks, Error> {
    let rev = sqlx::query_scalar(
        "SELECT c.stickers_blocked_rev FROM workspace_membership wm \
         LEFT JOIN expression_catalog c ON c.workspace_id=wm.workspace_id \
         WHERE wm.workspace_id=$1 AND wm.member_id=$2 AND wm.role <> 'guest'",
    )
    .bind(actor.workspace)
    .bind(actor.member)
    .fetch_optional(conn)
    .await?
    .ok_or(Error::Role)?;
    Ok(synced_blocks(rev))
}

/// What a workspace has of the sets.
#[derive(Debug, Default)]
pub struct Shelf {
    pub synced_blocks: StickerBlocks,
    pub can_add: bool,
    /// By set: whether the picker shows it.
    pub packs: BTreeMap<String, bool>,
    /// By set and number: the newest edition that was not deleted (0 for none) and whether any was.
    pub items: BTreeMap<(String, i32), (i32, bool)>,
    /// Active pictures the picker does not show: of a set that was taken out, or of an edition that has a newer one.
    pub out_of_picker: Vec<Uuid>,
}

/// Read by every person of the workspace: the picker of a guest leaves out the same pictures.
pub async fn shelf_in_tx(conn: &mut PgConnection, actor: Actor) -> Result<Shelf, Error> {
    let ws = actor.workspace;
    let mut shelf = Shelf {
        can_add: adder_in_tx(conn, ws, actor.member)
            .await?
            .is_some_and(|adder| adder.allows(None)),
        ..Shelf::default()
    };
    // 처음 더한 세트와 그 그림이 한꺼번에 보이도록 한 문장으로 읽어요.
    let rows = sqlx::query(
        "SELECT c.stickers_blocked_rev, p.pack_id, p.in_picker, i.item_no, i.item_rev, i.expression_id, e.status, \
                max(i.item_rev) OVER (PARTITION BY p.pack_id, i.item_no) AS newest \
           FROM expression_catalog c \
           LEFT JOIN expression_pack p ON p.workspace_id = c.workspace_id \
           LEFT JOIN expression_pack_item i ON i.workspace_id = p.workspace_id AND i.pack_id = p.pack_id \
           LEFT JOIN expression e ON e.workspace_id = i.workspace_id AND e.id = i.expression_id \
          WHERE c.workspace_id = $1 ORDER BY i.expression_id",
    )
    .bind(ws)
    .fetch_all(&mut *conn)
    .await?;
    if let Some(row) = rows.first() {
        shelf.synced_blocks = synced_blocks(row.try_get("stickers_blocked_rev")?);
    }
    for row in rows {
        let Some(set) = row.try_get::<Option<String>, _>("pack_id")? else {
            continue;
        };
        let shown = row.try_get("in_picker")?;
        shelf.packs.insert(set.clone(), shown);
        let Some(status) = row.try_get::<Option<String>, _>("status")? else {
            continue;
        };
        let newest: i32 = row.try_get("newest")?;
        let rev: i32 = row.try_get("item_rev")?;
        let old = rev < newest;
        if status == "active" && (old || !shown) {
            shelf.out_of_picker.push(row.try_get("expression_id")?);
        }
        let here = shelf
            .items
            .entry((set, row.try_get("item_no")?))
            .or_insert((0, false));
        if status == "deleted" {
            here.1 = true;
        } else {
            here.0 = here.0.max(rev);
        }
    }
    Ok(shelf)
}

/// What one pass of [`sync_blocks`] did.
#[derive(Debug, Default)]
pub struct Synced {
    pub workspaces: u64,
    /// Left for the next pass.
    pub failed: Vec<(Uuid, Error)>,
}

/// Bring every workspace up to this block list, once (§23.4). Reading is already closed by the list itself; this is what
/// tells the apps that are open. The read pool sees workspace ids and nothing else, and the write pool is bound to one
/// workspace at a time, as in [`crate::sweep_expired`]. A workspace that fails does not
/// hold up the others.
pub async fn sync_blocks(
    read_pool: &PgPool,
    write_pool: &PgPool,
    blocks: &StickerBlocks,
) -> Result<Synced, Error> {
    let safe: bool = sqlx::query_scalar(
        "SELECT NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname=current_user",
    )
    .fetch_one(write_pool)
    .await?;
    if !safe {
        return Err(Error::Role);
    }
    let (mut after, mut synced) = (Uuid::nil(), Synced::default());
    loop {
        let due = behind_workspaces(read_pool, &blocks.rev(), after).await?;
        let Some(last) = due.last() else { break };
        after = *last;
        for workspace in due {
            let blocks = blocks.clone();
            let brought = with_tenant_tx_prelude(
                write_pool,
                workspace,
                |_| Box::pin(async { Ok::<_, Error>(()) }),
                |_| Box::pin(async { Ok(()) }),
                move |conn| Box::pin(async move { sync_in_tx(conn, workspace, &blocks).await }),
            )
            .await;
            match brought {
                Ok(()) => synced.workspaces += 1,
                Err(error) => synced.failed.push((workspace, error)),
            }
        }
    }
    Ok(synced)
}

/// The one statement on the cross-workspace read pool.
async fn behind_workspaces(
    read_pool: &PgPool,
    rev: &str,
    after: Uuid,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT workspace_id FROM expression_catalog \
          WHERE COALESCE(stickers_blocked_rev, '') <> $1 AND workspace_id > $2 \
          ORDER BY workspace_id LIMIT 100",
    )
    .bind(rev)
    .bind(after)
    .fetch_all(read_pool)
    .await
}

/// Only what changed since the list this workspace was last brought to, and only pictures whose row is active: one that
/// was hidden or deleted here looks the same before and after.
async fn sync_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    blocks: &StickerBlocks,
) -> Result<(), Error> {
    catalog(conn, workspace).await?;
    let held: Option<String> = sqlx::query_scalar(
        "SELECT stickers_blocked_rev FROM expression_catalog WHERE workspace_id = $1",
    )
    .bind(workspace)
    .fetch_one(&mut *conn)
    .await?;
    let held = synced_blocks(held);
    let only_in = |list: &StickerBlocks, other: &StickerBlocks| -> Vec<String> {
        let other = other.keys();
        list.keys()
            .iter()
            .filter(|key| !other.contains(key))
            .cloned()
            .collect()
    };
    let taken = linked(conn, workspace, only_in(blocks, &held)).await?;
    touch(
        conn,
        workspace,
        None,
        &taken,
        |ids| Effect::Blocked(ids),
        &json!({}),
    )
    .await?;
    let freed = linked(conn, workspace, only_in(&held, blocks)).await?;
    touch(
        conn,
        workspace,
        None,
        &freed,
        |ids| Effect::Unblocked(ids),
        &json!({}),
    )
    .await?;
    sqlx::query("UPDATE expression_catalog SET stickers_blocked_rev = $2 WHERE workspace_id = $1")
        .bind(workspace)
        .bind(blocks.rev())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

async fn linked(
    conn: &mut PgConnection,
    workspace: Uuid,
    keys: Vec<String>,
) -> Result<Vec<Uuid>, Error> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_scalar(
        "SELECT e.id FROM expression_pack_item i \
           JOIN expression e ON e.workspace_id = i.workspace_id AND e.id = i.expression_id \
          WHERE i.workspace_id = $1 AND i.pack_id || '/' || i.item_no = ANY($2) \
            AND e.status = 'active' ORDER BY e.id",
    )
    .bind(workspace)
    .bind(keys)
    .fetch_all(&mut *conn)
    .await?)
}
