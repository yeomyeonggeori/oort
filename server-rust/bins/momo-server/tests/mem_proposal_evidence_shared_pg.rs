//! #7378 / ADR-0196 D7 — shared evidence verification extracted out of `mem_accept_proposal`.
//!
//! Real Postgres (`pgvector/pgvector:pg18`). Verifies:
//! 1. `mem_accept_proposal` delegates evidence checks to `mem_verify_proposal_evidence` and keeps no
//!    duplicate inline copy of those rules.
//! 2. Exact SQLSTATE + error message invariance across the six refusal samples (deleted evidence,
//!    edited-after-proposal evidence, forgotten memory, unreadable evidence / non-reader, pre-reset
//!    message, expired proposal) plus positive controls.
//! 3. `mem_verify_proposal_evidence(evidence_ids, viewer, as_of, [channel_id], [error_prefix])`
//!    works cleanly when future callers supply different arguments directly as `mem_definer`.
//! 4. `mem_verify_proposal_evidence` is `SECURITY INVOKER` with a pinned `search_path`, executable
//!    by `mem_definer` alone (no runtime role or `PUBLIC`, also after role bootstrap re-runs).
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test mem_proposal_evidence_shared_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `accept_calls_the_shared_evidence_verifier_with_no_duplicate_rules` | drop the call to `mem_verify_proposal_evidence` from `mem_accept_proposal` or duplicate inline evidence checks inside `mem_accept_proposal` |
//! | `six_refusal_samples_keep_exact_sqlstate_and_message` | alter any SQLSTATE, error message, or refusal guard across the six samples |
//! | `shared_verifier_accepts_arguments_independently_for_future_callers` | drop any argument-driven check (`p_viewer`, `p_as_of`, `p_channel_id`, `p_error_prefix`, fail-closed empty/null/dup) |
//! | `shared_verifier_is_executable_by_definer_alone_with_pinned_search_path` | grant `EXECUTE` to `PUBLIC` or any runtime role, unpin `search_path`, or flip to `SECURITY DEFINER` |

use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_test_support::{
    apply_schema_and_roles, database_url, ensure_schema_and_roles, momo_app_pool_with_max,
    momo_worker_password, superuser_pool_with_max,
};
use uuid::Uuid;

const ACCEPT_FN: &str = "public.mem_accept_proposal(uuid)";
const SHARED_EVIDENCE_FN: &str =
    "public.mem_verify_proposal_evidence(uuid[], uuid, timestamp with time zone, uuid, text)";

/// Opt-in only (`MOMO_TEST_REAPPLY_MIGRATION=1`): re-apply this change's migration (idempotent) so
/// a file-level sabotage (`# SAB:`) in the verify script is what the tests observe even on a
/// database that applied an earlier copy. Found by its suffix, whatever number it lands under.
async fn reapply_this_migration(su: &PgPool) {
    if std::env::var("MOMO_TEST_REAPPLY_MIGRATION").as_deref() != Ok("1") {
        return;
    }
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../server/Migrations");
    let path = std::fs::read_dir(&dir)
        .expect("migrations dir")
        .map(|e| e.expect("entry").path())
        .find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with("_mem_proposal_evidence_shared.sql"))
        })
        .expect("the #7378 migration (*_mem_proposal_evidence_shared.sql)");
    let number = |p: &std::path::Path| -> u32 {
        p.file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.split('_').next())
            .and_then(|n| n.parse().ok())
            .unwrap_or(0)
    };
    let mine = number(&path);
    for entry in std::fs::read_dir(&dir).expect("migrations dir") {
        let later = entry.expect("entry").path();
        if number(&later) <= mine {
            continue;
        }
        let text = std::fs::read_to_string(&later).unwrap_or_default();
        for f in ["mem_accept_proposal(", "mem_verify_proposal_evidence("] {
            assert!(
                !text.contains(&format!("FUNCTION {f}"))
                    && !text.contains(&format!("FUNCTION public.{f}")),
                "{} redefines {f}: re-applying the #7378 migration would downgrade it — drop the re-apply",
                later.display()
            );
        }
    }
    let sql = std::fs::read_to_string(&path).expect("read migration");
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .expect("re-apply the #7378 migration");
}

async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(4).await
}

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(4).await
}

async fn worker_pool(set_memory_role: bool) -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let password = momo_worker_password();
    let mut pool = PgPoolOptions::new().max_connections(4);
    if set_memory_role {
        pool = pool.after_connect(|conn, _meta| {
            Box::pin(async move {
                sqlx::query("SET ROLE momo_memory").execute(conn).await?;
                Ok(())
            })
        });
    }
    pool.connect_with(options.username("momo_worker").password(&password))
        .await
        .expect("connect as momo_worker (bootstrap_roles.sql)")
}

fn db_err(error: &sqlx::Error) -> (String, String) {
    match error {
        sqlx::Error::Database(db) => (
            db.code().map(|c| c.to_string()).unwrap_or_default(),
            db.message().to_string(),
        ),
        other => (String::new(), format!("non-db error: {other}")),
    }
}

fn arr(ids: &[Uuid]) -> String {
    if ids.is_empty() {
        "'{}'::uuid[]".to_string()
    } else {
        let items: Vec<String> = ids.iter().map(|i| format!("'{i}'")).collect();
        format!("ARRAY[{}]::uuid[]", items.join(","))
    }
}

async fn su_exec(su: &PgPool, sql: &str) {
    sqlx::query(sql).execute(su).await.expect(sql);
}

async fn su_count(su: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(su).await.expect(sql)
}

async fn set_gucs(tx: &mut sqlx::PgConnection, ws: Option<Uuid>, member: Option<Uuid>) {
    if let Some(ws) = ws {
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("ws guc");
    }
    if let Some(member) = member {
        sqlx::query("SELECT set_config('app.member_id', $1, true)")
            .bind(member.to_string())
            .execute(&mut *tx)
            .await
            .expect("member guc");
    }
}

struct World {
    ws: Uuid,
    ws_b: Uuid,
    alice: Uuid,
    bob: Uuid,
    carol: Uuid,
    dave: Uuid,
    agent: Uuid,
    bob_b: Uuid,
    general: Uuid, // public: alice, bob, carol, agent
    hr: Uuid,      // private: alice, bob
    dm_aa: Uuid,   // 1:1 dm: alice, agent
    ch_b: Uuid,    // public in ws_b: bob_b
}

async fn mk_member(su: &PgPool, ws: Uuid, kind: &str, ws_role: Option<&str>) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("m-{}", &id.simple().to_string()[..10]);
    sqlx::query(&format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, '{kind}', $3, $3)"
    ))
    .bind(id)
    .bind(ws)
    .bind(handle)
    .execute(su)
    .await
    .expect("member");
    if let Some(role) = ws_role {
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, $3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("workspace_membership");
    }
    id
}

async fn mk_channel(su: &PgPool, ws: Uuid, kind: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = if kind == "dm" {
        format!("'k-{id}'")
    } else {
        "NULL".to_string()
    };
    sqlx::query(&format!(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, dm_key) \
         VALUES ($1, $2, '{kind}', $3, '', $4, {dm_key})"
    ))
    .bind(id)
    .bind(ws)
    .bind(format!("c-{}", &id.simple().to_string()[..10]))
    .bind(creator)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    id
}

async fn join(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("membership");
}

async fn say(su: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("message");
    (id, seq)
}

async fn mention_run(su: &PgPool, w: &World, channel: Uuid, asker: Uuid, text: &str) -> Uuid {
    let (trigger, _) = say(su, w.ws, channel, asker, text).await;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status) \
         VALUES ($1, $2, $3, $4, $5, 'running')",
    )
    .bind(id)
    .bind(w.ws)
    .bind(w.agent)
    .bind(channel)
    .bind(trigger)
    .execute(su)
    .await
    .expect("agent_run");
    id
}

async fn setup() -> (PgPool, PgPool, PgPool, World) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let app = momo_app_pool().await;
    let wk = worker_pool(true).await;

    let ws = Uuid::new_v4();
    let ws_b = Uuid::new_v4();
    for id in [ws, ws_b] {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(id)
            .bind(format!("evsh-{id}"))
            .execute(&su)
            .await
            .expect("workspace");
    }
    let alice = mk_member(&su, ws, "human", Some("admin")).await;
    let bob = mk_member(&su, ws, "human", Some("member")).await;
    let carol = mk_member(&su, ws, "human", Some("member")).await;
    let dave = mk_member(&su, ws, "human", Some("member")).await;
    let agent = mk_member(&su, ws, "agent", None).await;
    let bob_b = mk_member(&su, ws_b, "human", Some("member")).await;

    let general = mk_channel(&su, ws, "public", alice).await;
    let hr = mk_channel(&su, ws, "private", alice).await;
    let dm_aa = mk_channel(&su, ws, "dm", alice).await;
    let ch_b = mk_channel(&su, ws_b, "public", bob_b).await;

    for m in [alice, bob, carol, agent] {
        join(&su, ws, general, m).await;
    }
    for m in [alice, bob] {
        join(&su, ws, hr, m).await;
    }
    for m in [alice, agent] {
        join(&su, ws, dm_aa, m).await;
    }
    join(&su, ws_b, ch_b, bob_b).await;

    (
        su,
        app,
        wk,
        World {
            ws,
            ws_b,
            alice,
            bob,
            carol,
            dave,
            agent,
            bob_b,
            general,
            hr,
            dm_aa,
            ch_b,
        },
    )
}

async fn propose_detailed(
    wk: &PgPool,
    ws: Uuid,
    run: Uuid,
    kind: &str,
    body: &str,
    evidence: &[Uuid],
) -> Result<Option<Uuid>, (String, String)> {
    let mut tx = wk.begin().await.expect("begin");
    set_gucs(&mut tx, Some(ws), None).await;
    let sql = format!(
        "SELECT mem_propose_item('{run}', '{kind}', $1, NULL, {})",
        arr(evidence)
    );
    match sqlx::query_scalar::<_, Option<Uuid>>(&sql)
        .bind(body)
        .fetch_one(&mut *tx)
        .await
    {
        Ok(id) => {
            tx.commit().await.expect("commit");
            Ok(id)
        }
        Err(e) => Err(db_err(&e)),
    }
}

async fn accept_detailed(
    app: &PgPool,
    ws: Uuid,
    viewer: Uuid,
    proposal: Uuid,
) -> Result<Uuid, (String, String)> {
    let mut tx = app.begin().await.expect("begin");
    set_gucs(&mut tx, Some(ws), Some(viewer)).await;
    match sqlx::query_scalar::<_, Uuid>("SELECT mem_accept_proposal($1)")
        .bind(proposal)
        .fetch_one(&mut *tx)
        .await
    {
        Ok(id) => {
            tx.commit().await.expect("commit");
            Ok(id)
        }
        Err(e) => Err(db_err(&e)),
    }
}

async fn pending_proposal(su: &PgPool, wk: &PgPool, w: &World, text: &str) -> (Uuid, Vec<Uuid>) {
    let (m1, _) = say(su, w.ws, w.general, w.alice, &format!("{text} — 근거 하나")).await;
    let (m2, _) = say(su, w.ws, w.general, w.bob, &format!("{text} — 근거 둘")).await;
    let run = mention_run(su, w, w.general, w.alice, "@agent 기억해 줄래요?").await;
    let pid = propose_detailed(wk, w.ws, run, "decision", text, &[m1, m2])
        .await
        .expect("propose")
        .expect("new proposal");
    (pid, vec![m1, m2])
}

async fn forge_proposal(
    su: &PgPool,
    w: &World,
    channel: Uuid,
    body: &str,
    evidence: &[Uuid],
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(&format!(
        "INSERT INTO mem_proposal (id, workspace_id, channel_id, agent_member_id, requester_member_id, \
         kind, body, evidence_message_ids, content_hash) VALUES ($1, $2, $3, $4, $5, 'fact', $6, {}, $7)",
        arr(evidence)
    ))
    .bind(id)
    .bind(w.ws)
    .bind(channel)
    .bind(w.agent)
    .bind(w.alice)
    .bind(body)
    .bind(format!("forged-{id}"))
    .execute(su)
    .await
    .expect("forge");
    id
}

async fn call_shared_as_definer(
    su: &PgPool,
    ws: Option<Uuid>,
    sql: &str,
) -> Result<(), (String, String)> {
    let mut tx = su.begin().await.expect("begin");
    set_gucs(&mut tx, ws, None).await;
    sqlx::query("SET LOCAL ROLE mem_definer")
        .execute(&mut *tx)
        .await
        .expect("set role mem_definer");
    let res = sqlx::query(sql).execute(&mut *tx).await.map(|_| ());
    let out = res.map_err(|e| db_err(&e));
    tx.rollback().await.ok();
    out
}

// ---------------------------------------------------------------------------
// 1. Single source of truth: mem_accept_proposal calls the shared verifier
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn accept_calls_the_shared_evidence_verifier_with_no_duplicate_rules() {
    let (su, app, wk, w) = setup().await;

    let accept_def: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::regprocedure)")
        .bind(ACCEPT_FN)
        .fetch_one(&su)
        .await
        .expect("accept functiondef");
    assert!(
        accept_def.contains("public.mem_verify_proposal_evidence("),
        "mem_accept_proposal must call public.mem_verify_proposal_evidence: {accept_def}"
    );
    // Evidence rules live in the shared function alone — no duplicated inline checks remain.
    for forbidden_inline in [
        "m.deleted_at IS NULL",
        "m.edited_at IS NOT NULL",
        "au.kind <> 'human'",
        "mem_member_can_read(",
    ] {
        assert!(
            !accept_def.contains(forbidden_inline),
            "mem_accept_proposal must not duplicate `{forbidden_inline}` inline"
        );
    }

    let shared_def: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::regprocedure)")
        .bind(SHARED_EVIDENCE_FN)
        .fetch_one(&su)
        .await
        .expect("shared functiondef");
    for required in [
        "m.deleted_at IS NULL AND m.state <> 'deleted'",
        "public.mem_member_can_read(m.channel_id, p_viewer)",
        "m.edited_at IS NOT NULL AND m.edited_at > p_as_of",
        "au.kind <> 'human'",
    ] {
        assert!(
            shared_def.contains(required),
            "shared verifier must contain `{required}`"
        );
    }

    // Sabotage proof: removing the call to mem_verify_proposal_evidence lets deleted evidence pass.
    let (pid, msgs) = pending_proposal(&su, &wk, &w, "공용 검증 호출 사보타주 표본이에요").await;
    su_exec(
        &su,
        &format!(
            "UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = '{}'",
            msgs[0]
        ),
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, pid).await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        ))
    );

    let call_stmt = "PERFORM public.mem_verify_proposal_evidence(\n    v_p.evidence_message_ids,\n    v_viewer,\n    v_p.created_at,\n    v_p.channel_id\n  );";
    assert!(
        accept_def.contains(call_stmt),
        "expected call statement not found in accept_def:\n{accept_def}"
    );
    let sabotaged_accept = accept_def.replacen(call_stmt, "NULL;", 1);
    let mut tx = su.begin().await.expect("begin");
    sqlx::query(&sabotaged_accept)
        .execute(&mut *tx)
        .await
        .expect("redefine accept");
    set_gucs(&mut tx, Some(w.ws), Some(w.bob)).await;
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .expect("set role");
    let leaked: Result<Uuid, _> = sqlx::query_scalar("SELECT mem_accept_proposal($1)")
        .bind(pid)
        .fetch_one(&mut *tx)
        .await;
    tx.rollback().await.ok();
    eprintln!("RED shared verifier call removed from mem_accept_proposal: {leaked:?}");
    assert!(
        leaked.is_ok(),
        "removing the shared verifier call must reopen acceptance of deleted evidence: {leaked:?}"
    );
}

// ---------------------------------------------------------------------------
// 2. Behaviour invariance: six refusal samples keep exact SQLSTATE + message
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn six_refusal_samples_keep_exact_sqlstate_and_message() {
    let (su, app, wk, w) = setup().await;
    let items_in_ws = || async {
        su_count(
            &su,
            &format!(
                "SELECT count(*) FROM mem_item WHERE workspace_id = '{}'",
                w.ws
            ),
        )
        .await
    };

    // Positive control: a healthy proposal still accepts cleanly.
    let (ok_pid, _) = pending_proposal(&su, &wk, &w, "정상 수락 대조 결정이에요").await;
    let ok_item = accept_detailed(&app, w.ws, w.bob, ok_pid)
        .await
        .expect("healthy proposal accepts");
    assert_eq!(items_in_ws().await, 1, "positive control stored one item");
    assert!(ok_item != Uuid::nil());

    // Sample 1: 근거 삭제 (deleted evidence)
    let (p_del, msgs_del) = pending_proposal(&su, &wk, &w, "표본 1 근거 삭제 결정이에요").await;
    su_exec(
        &su,
        &format!(
            "UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = '{}'",
            msgs_del[0]
        ),
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_del).await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        )),
        "sample 1 (deleted evidence)"
    );

    // Sample 2: 수정 (evidence edited after proposal)
    let (p_edit, msgs_edit) = pending_proposal(&su, &wk, &w, "표본 2 근거 수정 결정이에요").await;
    su_exec(
        &su,
        &format!(
            "UPDATE message SET edited_at = now() + interval '2 seconds' WHERE id = '{}'",
            msgs_edit[1]
        ),
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_edit).await,
        Err((
            "40001".into(),
            "mem_accept_proposal: evidence was edited after it was proposed".into()
        )),
        "sample 2 (edited evidence)"
    );

    // Sample 3: 잊힘 (forgotten memory in mem_suppress)
    let forgotten_text = "표본 3 잊힌 기억 orchid 결정이에요";
    let (p_fgt, _) = pending_proposal(&su, &wk, &w, forgotten_text).await;
    let (m_fgt, _) = say(&su, w.ws, w.general, w.alice, "잊을 항목 근거예요").await;
    let x_item = Uuid::new_v4();
    su_exec(
        &su,
        &format!(
            "INSERT INTO mem_item (id, workspace_id, space_kind, channel_id, kind, origin, body, \
             valid_from, content_hash, extractor_version, source_count) \
             VALUES ('{x_item}', '{ws}', 'channel', '{ch}', 'decision', 'extracted', '{forgotten_text}', \
                     now(), encode(sha256(convert_to('decision:' || lower('{forgotten_text}'), 'UTF8')), 'hex'), \
                     'test', 1)",
            ws = w.ws,
            ch = w.general
        ),
    )
    .await;
    su_exec(
        &su,
        &format!(
            "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
             VALUES ('{}', '{x_item}', '{m_fgt}', '{}')",
            w.ws, w.general
        ),
    )
    .await;
    {
        let mut tx = app.begin().await.expect("begin");
        set_gucs(&mut tx, Some(w.ws), Some(w.alice)).await;
        sqlx::query("SELECT mem_forget_item($1)")
            .bind(x_item)
            .execute(&mut *tx)
            .await
            .expect("forget item");
        tx.commit().await.expect("commit");
    }
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_fgt).await,
        Err((
            "55000".into(),
            "mem_accept_proposal: this memory was forgotten".into()
        )),
        "sample 3 (forgotten memory)"
    );

    // Sample 4: 읽을 수 없음 (non-reader, cross-channel forged evidence, and pre-join DM message)
    let (p_unr, _) = pending_proposal(&su, &wk, &w, "표본 4 읽기 불가 결정이에요").await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.dave, p_unr).await,
        Err(("42501".into(), "mem_proposal: not allowed".into())),
        "sample 4a (non-member decider)"
    );
    let (hr_msg, _) = say(&su, w.ws, w.hr, w.bob, "비공개 채널 메시지예요").await;
    let p_cross = forge_proposal(
        &su,
        &w,
        w.general,
        "다른 채널 근거 위조 제안이에요",
        &[hr_msg],
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.carol, p_cross).await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        )),
        "sample 4b (unreadable cross-channel evidence)"
    );
    let (dm_pre, _) = say(&su, w.ws, w.dm_aa, w.alice, "DM 합류 전 메시지예요").await;
    su_exec(
        &su,
        &format!(
            "UPDATE message SET created_at = now() - interval '2 hours' WHERE id = '{dm_pre}'"
        ),
    )
    .await;
    let p_dm_pre = forge_proposal(&su, &w, w.dm_aa, "DM 합류 전 근거 제안이에요", &[dm_pre]).await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.alice, p_dm_pre).await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        )),
        "sample 4c (DM message before joined_at)"
    );

    // Extra invariant check: agent-authored evidence still returns exact 23514 + message.
    let (agent_msg, _) = say(&su, w.ws, w.general, w.agent, "에이전트 발언이에요").await;
    let p_agent = forge_proposal(
        &su,
        &w,
        w.general,
        "에이전트 발언 근거 제안이에요",
        &[agent_msg],
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_agent).await,
        Err((
            "23514".into(),
            "mem_accept_proposal: evidence written by an agent or bot cannot support a memory"
                .into()
        )),
        "agent-authored evidence"
    );

    // Sample 6: 만료 (expired proposal)
    let (p_exp, _) = pending_proposal(&su, &wk, &w, "표본 6 만료 결정이에요").await;
    su_exec(
        &su,
        &format!(
            "UPDATE mem_proposal SET expires_at = now() - interval '1 minute' WHERE id = '{p_exp}'"
        ),
    )
    .await;
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_exp).await,
        Err((
            "55000".into(),
            "mem_accept_proposal: the proposal expired".into()
        )),
        "sample 6 (expired proposal)"
    );

    // None of the refusals above added any item beyond the initial positive control.
    assert_eq!(items_in_ws().await, 1, "no refusal may create a mem_item");

    // Sample 5: 초기화 전 글 (pre-reset message) — run last because reset clears workspace memory.
    let (p_pre_reset, msgs_pre_reset) =
        pending_proposal(&su, &wk, &w, "표본 5 초기화 전 글 결정이에요").await;
    {
        let mut tx = app.begin().await.expect("begin");
        set_gucs(&mut tx, Some(w.ws), Some(w.alice)).await;
        sqlx::query("SELECT mem_reset_workspace(0)")
            .execute(&mut *tx)
            .await
            .expect("reset workspace");
        tx.commit().await.expect("commit");
    }
    // 5a: accepting a proposal that existed before the reset fails with exact 42501 (deleted by reset).
    assert_eq!(
        accept_detailed(&app, w.ws, w.bob, p_pre_reset).await,
        Err(("42501".into(), "mem_proposal: not allowed".into())),
        "sample 5a (pre-reset proposal cleared by reset)"
    );
    // 5b: proposing with a pre-reset message fails with exact 55R01 + message.
    let post_run = mention_run(&su, &w, w.general, w.alice, "@agent 초기화 뒤 요청이에요").await;
    assert_eq!(
        propose_detailed(
            &wk,
            w.ws,
            post_run,
            "decision",
            "초기화 전 글로 다시 제안해요",
            &[msgs_pre_reset[0]]
        )
        .await,
        Err((
            "55R01".into(),
            "mem_propose_item: evidence predates a memory reset".into()
        )),
        "sample 5b (propose with pre-reset evidence)"
    );
    assert_eq!(
        items_in_ws().await,
        0,
        "workspace remains empty after reset"
    );
}

// ---------------------------------------------------------------------------
// 3. Reusable shape: (evidence_ids, viewer, as_of, [channel_id], [error_prefix])
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn shared_verifier_accepts_arguments_independently_for_future_callers() {
    let (su, _app, _wk, w) = setup().await;
    let (g1, _) = say(&su, w.ws, w.general, w.alice, "공용 검증 근거 하나예요").await;
    let (g2, _) = say(&su, w.ws, w.general, w.bob, "공용 검증 근거 둘이에요").await;
    let (hr_msg, _) = say(&su, w.ws, w.hr, w.alice, "비공개 방 근거예요").await;
    let (other_ws_msg, _) = say(&su, w.ws_b, w.ch_b, w.bob_b, "다른 워크스페이스 글이에요").await;

    // 3-arg call (evidence_ids, viewer, as_of) passes for readable live human messages.
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[g1, g2]),
                w.carol
            ),
        )
        .await,
        Ok(())
    );

    // Varying viewer: alice reads hr_msg, carol does not.
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[hr_msg]),
                w.alice
            ),
        )
        .await,
        Ok(())
    );
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[hr_msg]),
                w.carol
            ),
        )
        .await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        ))
    );

    // Varying channel_id: hr_msg with viewer=alice fails if pinned to general, passes if pinned to hr.
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now(), '{}')",
                arr(&[hr_msg]),
                w.alice,
                w.general
            ),
        )
        .await,
        Err((
            "23503".into(),
            "mem_accept_proposal: an evidence message is gone or not readable by the accepter"
                .into()
        ))
    );
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now(), '{}')",
                arr(&[hr_msg]),
                w.alice,
                w.hr
            ),
        )
        .await,
        Ok(())
    );

    // Varying as_of: edited message is refused when as_of < edited_at, allowed when as_of >= edited_at.
    su_exec(
        &su,
        &format!("UPDATE message SET edited_at = now() WHERE id = '{g2}'"),
    )
    .await;
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now() - interval '10 seconds')",
                arr(&[g1, g2]),
                w.alice
            ),
        )
        .await,
        Err((
            "40001".into(),
            "mem_accept_proposal: evidence was edited after it was proposed".into()
        ))
    );
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now() + interval '10 seconds')",
                arr(&[g1, g2]),
                w.alice
            ),
        )
        .await,
        Ok(())
    );

    // Varying caller prefix (5th arg): future callers can tag their own function name.
    assert_eq!(
        call_shared_as_definer(
            &su,
            Some(w.ws),
            &format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now(), NULL, 'work_result_accept')",
                arr(&[hr_msg]),
                w.carol
            ),
        )
        .await,
        Err((
            "23503".into(),
            "work_result_accept: an evidence message is gone or not readable by the accepter"
                .into()
        ))
    );

    // Fail-closed boundary cases: empty array, NULLs, missing workspace GUC, duplicate IDs, cross-workspace ID.
    let bad_calls = [
        (
            "empty evidence array",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence('{{}}'::uuid[], '{}', now())",
                w.alice
            ),
        ),
        (
            "NULL evidence array",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence(NULL::uuid[], '{}', now())",
                w.alice
            ),
        ),
        (
            "NULL viewer",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence({}, NULL::uuid, now())",
                arr(&[g1])
            ),
        ),
        (
            "NULL as_of",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', NULL::timestamptz)",
                arr(&[g1]),
                w.alice
            ),
        ),
        (
            "missing workspace GUC",
            None,
            format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[g1]),
                w.alice
            ),
        ),
        (
            "duplicate message id",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[g1, g1]),
                w.alice
            ),
        ),
        (
            "cross-workspace message id",
            Some(w.ws),
            format!(
                "SELECT public.mem_verify_proposal_evidence({}, '{}', now())",
                arr(&[other_ws_msg]),
                w.alice
            ),
        ),
    ];
    for (label, ws_guc, sql) in bad_calls {
        let out = call_shared_as_definer(&su, ws_guc, &sql).await;
        assert_eq!(
            out.as_ref().map_err(|(code, _)| code.as_str()),
            Err("23503"),
            "{label} must fail closed with 23503, got {out:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// 4. Execution lockdown + search_path pin (survives role bootstrap re-run)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn shared_verifier_is_executable_by_definer_alone_with_pinned_search_path() {
    let (su, app, wk_mem, w) = setup().await;
    let wk_plain = worker_pool(false).await;
    apply_schema_and_roles(&database_url());

    let (prosecdef, proconfig): (bool, Vec<String>) = sqlx::query_as(
        "SELECT prosecdef, COALESCE(proconfig, '{}') FROM pg_proc WHERE oid = $1::regprocedure",
    )
    .bind(SHARED_EVIDENCE_FN)
    .fetch_one(&su)
    .await
    .expect("pg_proc");
    assert!(
        !prosecdef,
        "{SHARED_EVIDENCE_FN} must be SECURITY INVOKER (runs under caller mem_definer)"
    );
    assert!(
        proconfig
            .iter()
            .any(|c| c == "search_path=pg_catalog, public, pg_temp"),
        "{SHARED_EVIDENCE_FN} must pin search_path: {proconfig:?}"
    );

    // Privilege matrix: only mem_definer (plus superuser) holds EXECUTE.
    for (role, expected) in [
        ("public", false),
        ("momo_app", false),
        ("momo_worker", false),
        ("momo_memory", false),
        ("momo_relay", false),
        ("momo_notifier", false),
        ("momo_platform_admin", false),
        ("mem_definer", true),
    ] {
        let exists: bool = sqlx::query_scalar(
            "SELECT $1 = 'public' OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)",
        )
        .bind(role)
        .fetch_one(&su)
        .await
        .expect("role exists");
        if !exists {
            continue;
        }
        let has: bool =
            sqlx::query_scalar("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')")
                .bind(role)
                .bind(SHARED_EVIDENCE_FN)
                .fetch_one(&su)
                .await
                .expect("has_function_privilege");
        assert_eq!(has, expected, "{role} EXECUTE {SHARED_EVIDENCE_FN}");
    }

    // Live execution negative controls: runtime roles are refused with 42501.
    let (g1, _) = say(&su, w.ws, w.general, w.alice, "권한 단정 근거 글이에요").await;
    let call_sql = format!(
        "SELECT public.mem_verify_proposal_evidence({}, '{}', now(), '{}')",
        arr(&[g1]),
        w.alice,
        w.general
    );
    for (label, pool) in [
        ("momo_app", &app),
        ("momo_worker", &wk_plain),
        ("momo_memory", &wk_mem),
    ] {
        let mut tx = pool.begin().await.expect("begin");
        set_gucs(&mut tx, Some(w.ws), Some(w.alice)).await;
        let err = sqlx::query(&call_sql)
            .execute(&mut *tx)
            .await
            .expect_err(&format!(
                "{label} must not execute shared verifier directly"
            ));
        tx.rollback().await.ok();
        assert_eq!(
            db_err(&err).0,
            "42501",
            "{label} direct execution must fail with 42501"
        );
    }

    // Positive control: mem_definer executes cleanly.
    assert_eq!(
        call_shared_as_definer(&su, Some(w.ws), &call_sql).await,
        Ok(())
    );

    // Sabotage proof: granting EXECUTE to momo_app inside a rolled-back tx lets momo_app call it.
    let mut tx = su.begin().await.expect("begin");
    sqlx::query(&format!(
        "GRANT EXECUTE ON FUNCTION {SHARED_EVIDENCE_FN} TO momo_app"
    ))
    .execute(&mut *tx)
    .await
    .expect("grant (rolled back)");
    set_gucs(&mut tx, Some(w.ws), Some(w.alice)).await;
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .expect("set role");
    let opened = sqlx::query(&call_sql).execute(&mut *tx).await;
    tx.rollback().await.ok();
    assert!(
        opened.is_ok(),
        "sabotage grant must let momo_app reach the function (proving REVOKE was the wall): {opened:?}"
    );
}
