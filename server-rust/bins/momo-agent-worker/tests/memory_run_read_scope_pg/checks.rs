//! #7389 / ADR-0196 D17. Reuse the recording fixtures and the real worker role.
//! Every changed state and its single missing check are local to a rolled-back transaction.

use super::{
    add_item_over, ensure_schema_and_roles, mem, momo_worker_pool, new_channel, new_member,
    new_workspace, post_in, seed, superuser_pool, write_digest_over, Fx, PgPool, RunReadKind, Uuid,
};

const REVOKE: &str =
    "UPDATE agent_team_memory_grant SET revoked_by_member_id = granted_by_member_id, \
                      revoked_at = clock_timestamp() WHERE agent_member_id = $1";
const OPT_OUT: &str = "UPDATE agent_team_memory_grant SET owner_opted_out = true, \
                      owner_opted_out_by = granted_by_member_id, owner_opted_out_at = clock_timestamp() \
                      WHERE agent_member_id = $1";

struct Sample {
    su: PgPool,
    worker: PgPool,
    fx: Fx,
    answer: Uuid,
    run: Uuid,
    first: Uuid,
}

impl Sample {
    async fn new(dm: bool) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let worker = momo_worker_pool().await;
        let fx = seed(&su).await;
        let answer = if dm {
            fx.dm
        } else {
            new_channel(&su, fx.ws, "private", &[fx.alice, fx.agent]).await
        };
        let (first, _) = post_in(&worker, fx.ws, answer, fx.alice, "window").await;
        let (trigger, _) = post_in(&worker, fx.ws, answer, fx.alice, "trigger").await;
        // An edit that predates this run must remain usable.
        sqlx::query("UPDATE message SET edited_at = clock_timestamp() WHERE id = $1")
            .bind(first)
            .execute(&su)
            .await
            .unwrap();
        let run: Uuid = sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id) \
             VALUES ($1, $2, $3, $4) RETURNING id",
        )
        .bind(fx.ws)
        .bind(fx.agent)
        .bind(answer)
        .bind(trigger)
        .fetch_one(&su)
        .await
        .unwrap();
        let count = mem::with_memory_tx(&worker, fx.ws, move |conn| {
            Box::pin(
                async move { mem::record_run_window_reads(conn, run, &[first, trigger]).await },
            )
        })
        .await
        .unwrap();
        assert_eq!(count, 2);
        Self {
            su,
            worker,
            fx,
            answer,
            run,
            first,
        }
    }

    async fn verdict(&self) -> (bool, bool) {
        let (run, answer) = (self.run, self.answer);
        mem::with_memory_tx(&self.worker, self.fx.ws, move |conn| {
            Box::pin(async move {
                Ok((
                    mem::run_read_outside_answer(conn, run).await?,
                    mem::run_read_scope_valid(conn, run, answer, true).await?,
                ))
            })
        })
        .await
        .unwrap()
    }

    async fn tool(&self, kind: RunReadKind, id: Uuid) {
        let run = self.run;
        let count = mem::with_memory_tx(&self.worker, self.fx.ws, move |conn| {
            Box::pin(async move { mem::record_run_tool_reads(conn, run, kind, &[id]).await })
        })
        .await
        .unwrap();
        assert!(count > 0);
    }

    async fn memory(&self) -> (Uuid, Uuid) {
        let f = &self.fx;
        let a = post_in(&self.worker, f.ws, f.hr, f.alice, "source one").await;
        let b = post_in(&self.worker, f.ws, f.hr, f.alice, "source two").await;
        let digest = write_digest_over(&self.worker, f.ws, f.hr, &[a, b], "source digest").await;
        let item = add_item_over(
            &self.worker,
            f.ws,
            digest,
            vec![a.0, b.0],
            "release schedule",
        )
        .await;
        (digest, item)
    }

    // The original must reject the changed sample. Removing just this guard must make
    // the same negative assertion fail, with both verdicts evaluated as momo_memory.
    async fn rejects(
        &self,
        label: &str,
        change: &str,
        target: Uuid,
        guard: &str,
        replacement: &str,
    ) {
        let (outside, valid) = self.verdict().await;
        assert!(valid, "{label}: unchanged scope");
        let mut tx = self.su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(self.fx.ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let n = sqlx::query(change)
            .bind(target)
            .execute(&mut *tx)
            .await
            .unwrap();
        assert_eq!(n.rows_affected(), 1, "{label}: fixture");
        let original: String = sqlx::query_scalar(
            "SELECT pg_get_functiondef('public.mem_run_read_scope_valid(uuid,uuid,boolean)'::regprocedure)",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        for weakened in [false, true] {
            if weakened {
                assert_eq!(original.matches(guard).count(), 1, "{label}: guard");
                sqlx::raw_sql(&original.replace(guard, replacement))
                    .execute(&mut *tx)
                    .await
                    .unwrap();
            }
            sqlx::query("SET LOCAL ROLE momo_memory")
                .execute(&mut *tx)
                .await
                .unwrap();
            let valid = mem::run_read_scope_valid(&mut tx, self.run, self.answer, true)
                .await
                .unwrap();
            assert_eq!(valid, weakened, "{label}: weakened={weakened}");
            assert_eq!(
                mem::run_read_outside_answer(&mut tx, self.run)
                    .await
                    .unwrap(),
                outside
            );
            sqlx::query("RESET ROLE").execute(&mut *tx).await.unwrap();
        }
        tx.rollback().await.unwrap();
        assert_eq!(self.verdict().await, (outside, true));
        eprintln!("{label}: unchanged=true changed=false guard_removed=true restored=true");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn window_rechecks_each_message_and_current_guest_floor_without_memory() {
    let s = Sample::new(false).await;
    assert_eq!(s.verdict().await, (false, true));
    s.rejects(
        "deleted",
        "UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = $1",
        s.first,
        "m.deleted_at IS NULL AND m.state <> 'deleted'",
        "true",
    )
    .await;
    s.rejects(
        "edited",
        "UPDATE message SET body = 'changed', edited_at = clock_timestamp() WHERE id = $1",
        s.first,
        "m.edited_at IS NULL OR m.edited_at <= v_created",
        "true",
    )
    .await;
    s.rejects(
        "forgotten",
        "INSERT INTO mem_suppress_msg (workspace_id, channel_id, message_id) \
         SELECT workspace_id, channel_id, id FROM message WHERE id = $1",
        s.first,
        "sm.message_id = m.id",
        "false",
    )
    .await;
    let guest = new_member(&s.su, s.fx.ws, "human", "guest", "guest").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, history_from_seq) \
         VALUES ($1, $2, $3, 'guest', 1)",
    )
    .bind(s.fx.ws)
    .bind(s.answer)
    .bind(guest)
    .execute(&s.su)
    .await
    .unwrap();
    s.rejects(
        "audience",
        "UPDATE membership SET history_from_seq = 2 WHERE member_id = $1",
        guest,
        "m.seq >= v_guest_floor",
        "true",
    )
    .await;
    for change in [OPT_OUT, REVOKE] {
        let n = sqlx::query(change)
            .bind(s.fx.agent)
            .execute(&s.su)
            .await
            .unwrap();
        assert_eq!(n.rows_affected(), 1);
        assert_eq!(s.verdict().await, (false, true), "window only");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn automatic_item_alone_widens_a_dm_and_rechecks_item_and_both_permissions() {
    let s = Sample::new(true).await;
    assert_eq!(s.verdict().await, (false, true));
    let (_, item) = s.memory().await;
    let (run, requester) = (s.run, s.fx.alice);
    mem::with_memory_tx(&s.worker, s.fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_serving(conn, run, requester, &[], &[item], 0, 200, 40, true).await
        })
    })
    .await
    .unwrap();
    assert_eq!(s.verdict().await, (true, true), "no tool call");
    s.rejects(
        "retired",
        "UPDATE mem_item SET retired_at = now(), retired_reason = 'decayed' WHERE id = $1",
        item,
        "public.mem_item_audience_ok(i.id, v_answer, v_req)",
        "true",
    )
    .await;
    for (label, change) in [("revoked", REVOKE), ("owner_opted_out", OPT_OUT)] {
        s.rejects(
            label,
            change,
            s.fx.agent,
            "NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok)",
            "false",
        )
        .await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn tool_message_rechecks_requester_source_membership_and_history() {
    let s = Sample::new(true).await;
    let (id, _) = post_in(&s.worker, s.fx.ws, s.fx.hr, s.fx.alice, "evidence").await;
    s.tool(RunReadKind::Message, id).await;
    assert_eq!(s.verdict().await, (true, true));
    s.rejects(
        "requester",
        "UPDATE membership SET left_at = now() WHERE channel_id = $1",
        s.fx.hr,
        "reader.left_at IS NULL",
        "true",
    )
    .await;
    s.rejects(
        "requester_floor",
        "UPDATE membership SET history_from_seq = 2 WHERE channel_id = $1",
        s.fx.hr,
        "m.seq >= reader.history_from_seq",
        "true",
    )
    .await;
    s.rejects(
        "evidence_only",
        REVOKE,
        s.fx.agent,
        "NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok)",
        "false",
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn destination_and_tenant_are_bound_to_the_run() {
    let s = Sample::new(true).await;
    let (run, answer, other) = (s.run, s.answer, s.fx.hr);
    assert_eq!(s.verdict().await, (false, true));
    let foreign_ws = new_workspace(&s.su, "other7389").await;
    for (workspace, channel) in [(s.fx.ws, other), (foreign_ws, answer)] {
        let valid = mem::with_memory_tx(&s.worker, workspace, move |conn| {
            Box::pin(async move { mem::run_read_scope_valid(conn, run, channel, true).await })
        })
        .await
        .unwrap();
        assert!(!valid);
    }
    let err = mem::with_memory_tx(&s.worker, foreign_ws, move |conn| {
        Box::pin(async move { mem::run_read_outside_answer(conn, run).await })
    })
    .await
    .expect_err("a foreign run is not a narrow read");
    assert!(matches!(err, momo_db::DbError::Sqlx(ref e) if super::sqlstate(e) == "23503"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn tool_digest_and_topic_must_still_be_visible() {
    let s = Sample::new(true).await;
    let (digest, item) = s.memory().await;
    s.tool(RunReadKind::Digest, digest).await;
    assert_eq!(s.verdict().await, (true, true));
    s.rejects(
        "stale_digest",
        "UPDATE mem_digest SET stale = true WHERE id = $1",
        digest,
        "public.mem_digest_audience_ok(d.id, v_answer, v_req)",
        "true",
    )
    .await;
    let topic = mem::with_memory_tx(&s.worker, s.fx.ws, move |conn| {
        Box::pin(async move {
            momo_agent::memory_cons::topic_assign(conn, item, None, Some("schedule"), 60).await
        })
    })
    .await
    .unwrap()
    .expect("new topic");
    s.tool(RunReadKind::Topic, topic).await;
    s.rejects(
        "topic_label_source",
        "UPDATE mem_item SET stale = true WHERE id = $1",
        item,
        "WHEN 'topic' THEN EXISTS",
        "WHEN 'topic' THEN true OR EXISTS",
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn same_channel_memory_is_narrow_but_still_requires_a_grant() {
    let s = Sample::new(false).await;
    s.tool(RunReadKind::Message, s.first).await;
    assert_eq!(s.verdict().await, (false, true));
    s.rejects(
        "same_channel_memory",
        REVOKE,
        s.fx.agent,
        "NOT public.mem_run_team_memory_ok(p_run_id, p_default_ok)",
        "false",
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn hardening_rechecks_topic_summary_outside_trigger_window_channel_and_digest_switch() {
    // M-1: a leaf topic with a summary fails if any summary source item disappears even when another
    // item keeps the topic label alive.
    let s = Sample::new(true).await;
    let a = post_in(&s.worker, s.fx.ws, s.fx.hr, s.fx.alice, "source one").await;
    let b = post_in(&s.worker, s.fx.ws, s.fx.hr, s.fx.alice, "source two").await;
    let c = post_in(&s.worker, s.fx.ws, s.fx.hr, s.fx.alice, "source three").await;
    let digest = write_digest_over(&s.worker, s.fx.ws, s.fx.hr, &[a, b, c], "source digest").await;
    let item_a = add_item_over(&s.worker, s.fx.ws, digest, vec![a.0], "release schedule").await;
    let item_b = add_item_over(&s.worker, s.fx.ws, digest, vec![b.0, c.0], "rollback owner").await;
    let topic = mem::with_memory_tx(&s.worker, s.fx.ws, move |conn| {
        Box::pin(async move {
            let tid =
                momo_agent::memory_cons::topic_assign(conn, item_a, None, Some("release plan"), 60)
                    .await?
                    .expect("new topic");
            momo_agent::memory_cons::topic_assign(conn, item_b, Some(tid), None, 60).await?;
            let saved = momo_agent::memory_cons::topic_set_summary(
                conn,
                tid,
                "Release schedule and rollback ownership.",
                &[item_a, item_b],
                "test-model",
            )
            .await?;
            assert!(saved);
            Ok(tid)
        })
    })
    .await
    .unwrap();
    s.tool(RunReadKind::Topic, topic).await;
    assert_eq!(s.verdict().await, (true, true));
    s.rejects(
        "topic_summary_source",
        "UPDATE mem_item SET retired_at = now(), retired_reason = 'decayed' WHERE id = $1",
        item_b,
        "t.summary IS NOT NULL",
        "true",
    )
    .await;

    // M-2: an outside-answer run with no window reads (e.g. external port) must still reject if
    // its trigger message is deleted.
    let (trigger_only, _) = post_in(&s.worker, s.fx.ws, s.fx.dm, s.fx.alice, "direct ask").await;
    let port_run: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(s.fx.ws)
    .bind(s.fx.agent)
    .bind(s.fx.dm)
    .bind(trigger_only)
    .fetch_one(&s.su)
    .await
    .unwrap();
    let port = Sample {
        su: s.su.clone(),
        worker: s.worker.clone(),
        fx: Fx {
            ws: s.fx.ws,
            alice: s.fx.alice,
            agent: s.fx.agent,
            dm: s.fx.dm,
            hr: s.fx.hr,
        },
        answer: s.fx.dm,
        run: port_run,
        first: trigger_only,
    };
    port.tool(RunReadKind::Message, c.0).await;
    assert_eq!(port.verdict().await, (true, true));
    port.rejects(
        "outside_trigger_deleted",
        "UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = $1",
        trigger_only,
        "tm.deleted_at IS NULL AND tm.state <> 'deleted'",
        "true",
    )
    .await;

    // M-3a: an off-channel message recorded as source='window' cannot bypass channel memory switch.
    let off_ch = new_channel(&s.su, s.fx.ws, "private", &[s.fx.alice, s.fx.agent]).await;
    let (off_msg, _) = post_in(&s.worker, s.fx.ws, off_ch, s.fx.alice, "secret off-ch").await;
    let count = mem::with_memory_tx(&s.worker, s.fx.ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, port_run, &[off_msg]).await })
    })
    .await
    .unwrap();
    assert_eq!(count, 1);
    port.rejects(
        "window_off_channel_switch",
        "INSERT INTO mem_settings (workspace_id, scope, channel_id, excluded) \
         SELECT workspace_id, 'channel', id, true FROM channel WHERE id = $1",
        off_ch,
        "s.source = 'window' AND m.channel_id = v_answer",
        "s.source = 'window'",
    )
    .await;

    // M-3b: WHEN 'digest' checks mem_channel_switch directly even without evidence message rows.
    let s_dig = Sample::new(true).await;
    let (dig_only, _) = s_dig.memory().await;
    s_dig.tool(RunReadKind::Digest, dig_only).await;
    sqlx::query(
        "DELETE FROM mem_run_read_scope WHERE run_id = $1 AND kind = 'message' AND source = 'tool'",
    )
    .bind(s_dig.run)
    .execute(&s_dig.su)
    .await
    .unwrap();
    assert_eq!(s_dig.verdict().await, (true, true));
    s_dig
        .rejects(
            "digest_channel_switch",
            "INSERT INTO mem_settings (workspace_id, scope, channel_id, excluded) \
             SELECT workspace_id, 'channel', id, true FROM channel WHERE id = $1",
            s_dig.fx.hr,
            "AND public.mem_channel_switch(d.channel_id)",
            "",
        )
        .await;
}
