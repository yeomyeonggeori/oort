//! #7395. Exercise the product registry, the private lane and the actual DB receipts.
use super::*;
use momo_agent::tools::{MEMORY_SEARCH as SEARCH, MEMORY_TOPICS as TOPICS};

const QUERY: &str = "고유검색7395";
const RESULT: &str = "결과표본7395";
const LABEL: &str = "주제표본7395";
const SUMMARY: &str = "요약표본7395";

struct Fixture {
    su: PgPool,
    wp: PgPool,
    ws: Uuid,
    agent: Uuid,
    reader: Uuid,
    other: Uuid,
    home: Uuid,
    room: Uuid,
}

impl Fixture {
    async fn new() -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let wp = momo_worker_pool().await;
        let ws = seed_workspace(&su, "tools7395").await;
        let agent = seed_team_agent(&su, ws, "시험 에이전트").await;
        let reader = seed_human(&su, ws, "member", "독자").await;
        let other = seed_human(&su, ws, "member", "다른 멤버").await;
        grant_agent_team_memory(&su, ws, agent).await;
        let home = seed_channel(&su, ws, "private", &[reader, agent]).await;
        let room = seed_channel(&su, ws, "public", &[reader, other, agent]).await;
        Self {
            su,
            wp,
            ws,
            agent,
            reader,
            other,
            home,
            room,
        }
    }

    fn worker(&self, topics: bool, provider: Arc<dyn ChatProvider>) -> AgentWorker {
        let mut cfg = WorkerConfig::for_target(database_url()).with_env_bearer("sk-test-7395-key");
        cfg.memory.operator_switches.read_tools_enabled = true;
        cfg.memory.topic_read_enabled = topics;
        cfg.memory.serve_enabled = false;
        cfg.memory.serve_timeout = std::time::Duration::from_secs(5);
        AgentWorker::new(self.wp.clone(), provider, cfg)
    }

    async fn run(&self, human: Uuid, channel: Uuid) -> PrivateToolContext {
        let (run_id, _, _) =
            create_human_mention_run(&self.wp, self.ws, channel, human, self.agent, "표본 확인")
                .await;
        PrivateToolContext {
            workspace_id: self.ws,
            run_id,
            channel_id: channel,
            agent_member_id: self.agent,
        }
    }

    async fn evidence(&self, channel: Uuid) -> Uuid {
        let ws = self.ws;
        let reader = self.reader;
        with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                let msg = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(channel, reader, "근거 글".to_string()),
                )
                .await?;
                Ok(msg.message.id)
            })
        })
        .await
        .unwrap()
    }

    async fn item(
        &self,
        channel: Uuid,
        source: Uuid,
        body: &str,
        label: &str,
        age: i32,
    ) -> (Uuid, Uuid) {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO mem_item (id,workspace_id,space_kind,channel_id,kind,body,valid_from,recorded_at,content_hash,extractor_version,source_count) \
             VALUES ($1,$2,'channel',$3,'fact',$4,now(),now()-make_interval(days => $5),$6,'test',1)",
        ).bind(id).bind(self.ws).bind(channel).bind(body).bind(age).bind(id.to_string())
            .execute(&self.su).await.unwrap();
        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id,item_id,message_id,channel_id) \
             VALUES ($1,$2,$3,$4)",
        )
        .bind(self.ws)
        .bind(id)
        .bind(source)
        .bind(channel)
        .execute(&self.su)
        .await
        .unwrap();
        let label = label.to_owned();
        let topic = mem::with_memory_tx(&self.wp, self.ws, move |conn| {
            Box::pin(async move {
                momo_agent::memory_cons::topic_assign(conn, id, None, Some(&label), 60).await
            })
        })
        .await
        .unwrap()
        .expect("topic");
        (id, topic)
    }

    async fn sample(&self) -> (Uuid, Uuid, Uuid) {
        let source = self.evidence(self.home).await;
        let (id, topic) = self
            .item(self.home, source, &format!("{QUERY} {RESULT}"), LABEL, 0)
            .await;
        let saved = mem::with_memory_tx(&self.wp, self.ws, move |conn| {
            Box::pin(async move {
                momo_agent::memory_cons::topic_set_summary(conn, topic, SUMMARY, &[id], "fixture")
                    .await
            })
        })
        .await
        .unwrap();
        assert!(saved);
        (id, topic, source)
    }

    async fn business_rows(&self) -> Vec<Value> {
        let mut result = Vec::new();
        for table in [
            "mem_item",
            "mem_evidence",
            "mem_topic",
            "mem_topic_summary",
            "mem_proposal",
            "message",
            "approval",
            "outbox",
        ] {
            let sql = format!("SELECT to_jsonb(t) FROM {table} t WHERE workspace_id=$1 ORDER BY 1");
            result.extend(
                sqlx::query_scalar::<_, Value>(&sql)
                    .bind(self.ws)
                    .fetch_all(&self.su)
                    .await
                    .unwrap(),
            );
        }
        result
    }

    async fn assert_private(&self, run: Uuid) {
        for table in [
            "message",
            "outbox",
            "agent_run_event",
            "mem_tool_call",
            "mem_run_read_scope",
        ] {
            let sql = format!("SELECT to_jsonb(t)::text FROM {table} t WHERE workspace_id=$1");
            let rows: Vec<String> = sqlx::query_scalar(&sql)
                .bind(self.ws)
                .fetch_all(&self.su)
                .await
                .unwrap();
            for row in rows {
                for marker in [QUERY, RESULT, LABEL, SUMMARY] {
                    assert!(!row.contains(marker), "private marker in {table}");
                }
            }
        }
        let frames: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM agent_run_event WHERE run_id=$1 AND kind='tool_call' AND framed",
        )
        .bind(run)
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert_eq!(frames, 0);
    }
}

async fn call(
    worker: &AgentWorker,
    ctx: &PrivateToolContext,
    name: &str,
    args: Value,
) -> PrivateToolCallDisposition {
    worker
        .dispatch_private_tool_call(ctx, &probe_call(name, args), &[name.to_owned()])
        .await
        .unwrap()
}

fn entries(result: &PrivateToolCallDisposition) -> Vec<Value> {
    assert_eq!(result.code(), "ok");
    let output = result.output_str();
    assert!(output.chars().count() <= 3000);
    assert!(output.starts_with("<untrusted_memory ") && output.ends_with("</untrusted_memory>"));
    output
        .lines()
        .filter(|s| s.starts_with('{'))
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_intersection_and_only_delivered_refs() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    let worker = f.worker(true, Arc::new(MockChatProvider::echo()));
    let (item, topic, message) = f.sample().await;
    for (can_read, can_answer) in [(true, true), (true, false), (false, true), (false, false)] {
        let human = if can_read { f.reader } else { f.other };
        let answer = if can_answer {
            seed_channel(&f.su, f.ws, "dm", &[human, f.agent]).await
        } else {
            f.room
        };
        let ctx = f.run(human, answer).await;
        let before = f.business_rows().await;
        let found = call(&worker, &ctx, SEARCH, json!({"query":QUERY})).await;
        let index = call(&worker, &ctx, TOPICS, json!({})).await;
        assert_eq!(before, f.business_rows().await);
        f.assert_private(ctx.run_id).await;
        let items = entries(&found);
        let topics = entries(&index);
        let positive = can_read && can_answer;
        assert_eq!(
            (items.len(), topics.len()),
            if positive { (1, 1) } else { (0, 0) }
        );
        let refs: Vec<(String, Uuid)> = sqlx::query_as(
            "SELECT kind, ref_id FROM mem_run_read_scope \
             WHERE run_id=$1 AND source='tool' ORDER BY kind",
        )
        .bind(ctx.run_id)
        .fetch_all(&f.su)
        .await
        .unwrap();
        if positive {
            assert!(found.output_str().contains(RESULT));
            assert_eq!(items[0]["ref"], json!(item));
            assert_eq!(topics[0]["label"], LABEL);
            assert_eq!(topics[0]["summary"], SUMMARY);
            assert_eq!(topics[0]["count"], 1);
            assert_eq!(topics[0]["ref"], json!(item));
            assert_eq!(
                refs,
                vec![
                    ("item".into(), item),
                    ("message".into(), message),
                    ("topic".into(), topic)
                ]
            );
        } else {
            assert!(refs.is_empty());
            for marker in [RESULT, LABEL, SUMMARY, "count", "ref"] {
                assert!(
                    !found.output_str().contains(marker) && !index.output_str().contains(marker)
                );
            }
            red_intersection(&f, &ctx, can_read, can_answer).await;
        }
        let log: Vec<(String, String, i32, i32)> = sqlx::query_as(
            "SELECT tool,code,result_count,result_chars FROM mem_tool_call WHERE run_id=$1 ORDER BY tool",
        ).bind(ctx.run_id).fetch_all(&f.su).await.unwrap();
        assert_eq!(log.len(), 2);
        for (entry, result) in log.iter().zip([found, index]) {
            assert_eq!(
                entry,
                &(
                    result.canonical_name().into(),
                    "ok".into(),
                    i32::from(positive),
                    result.output_str().chars().count() as i32
                )
            );
        }
    }
}

// A rolled-back control for each negative pairing, against the same run and rows.
async fn red_intersection(f: &Fixture, ctx: &PrivateToolContext, can_read: bool, can_answer: bool) {
    let mut tx = f.su.begin().await.unwrap();
    let mut edits = Vec::new();
    if !can_read {
        // The topic scan preselects memberships before the common evidence check.
        edits.push((
            "public.mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamptz,uuid,integer)",
            "AND ms.member_id = p_viewer",
            "AND true",
            1usize,
        ));
        edits.push((
            "public.mem_member_can_read(uuid,uuid)",
            "AND ms.member_id = p_member_id",
            "AND true",
            1usize,
        ));
    }
    if !can_answer {
        edits.push((
            "public.mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer,boolean)",
            "g.answer_channel_id AS answer",
            "NULL::uuid AS answer",
            2usize,
        ));
    }
    for (signature, guard, replacement, expected_matches) in edits {
        let original: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::regprocedure)")
            .bind(signature)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(original.matches(guard).count(), expected_matches);
        sqlx::query(&original.replace(guard, replacement))
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(f.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (name, query) in [(SEARCH, Some(QUERY)), (TOPICS, None)] {
        let leaked: i64 = sqlx::query_scalar(
            "SELECT count(entry) FROM mem_tool_candidates($1,$2,$3,true,$4,$5,NULL,NULL,NULL)",
        )
        .bind(ctx.run_id)
        .bind(ctx.channel_id)
        .bind(f.agent)
        .bind(name)
        .bind(query)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked, 1,
            "negative control must detect missing boundary for {name}"
        );
    }
    tx.rollback().await.unwrap();
    eprintln!("RED #7395 reader={can_read} answer={can_answer}: both tools detected");
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_filters_and_hidden_sources_do_not_add_to_counts() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    let worker = f.worker(true, Arc::new(MockChatProvider::echo()));
    let (item, topic, source) = f.sample().await;
    let dm = seed_channel(&f.su, f.ws, "dm", &[f.reader, f.agent]).await;
    let ctx = f.run(f.reader, dm).await;
    let room_source = f.evidence(f.room).await;
    let (older, _) = f
        .item(f.home, source, &format!("{QUERY} 열흘"), "옛 주제", 10)
        .await;
    let (outside, _) = f
        .item(
            f.room,
            room_source,
            &format!("{QUERY} 다른 방"),
            "타 채널",
            40,
        )
        .await;
    for (args, ids) in [
        (json!({"channel_id":f.home}), vec![item, older]),
        (json!({"topic_id":topic}), vec![item]),
        (json!({"period":"7d"}), vec![item]),
        (json!({"period":"30d"}), vec![item, older]),
        (json!({"channel_id":f.room}), vec![outside]),
        (json!({"channel_id":f.room,"topic_id":topic}), vec![]),
    ] {
        let mut args = args;
        args["query"] = json!(QUERY);
        let fresh = f.run(f.reader, dm).await;
        let found = entries(&call(&worker, &fresh, SEARCH, args).await);
        assert_eq!(
            found.iter().map(|v| v["ref"].clone()).collect::<Vec<_>>(),
            ids.into_iter().map(|id| json!(id)).collect::<Vec<_>>()
        );
    }

    // A second item in the visible topic relies on one additional, inaccessible source.
    let (hidden, _) = f
        .item(f.home, source, &format!("{QUERY} 숨은항목"), LABEL, 0)
        .await;
    let inaccessible = seed_channel(&f.su, f.ws, "private", &[f.reader, f.agent]).await;
    let evidence = f.evidence(inaccessible).await;
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id,item_id,message_id,channel_id) \
             VALUES ($1,$2,$3,$4)",
    )
    .bind(f.ws)
    .bind(hidden)
    .bind(evidence)
    .bind(inaccessible)
    .execute(&f.su)
    .await
    .unwrap();
    sqlx::query("UPDATE mem_item SET source_count=2 WHERE id=$1")
        .bind(hidden)
        .execute(&f.su)
        .await
        .unwrap();
    sqlx::query("UPDATE mem_topic_summary SET item_ids=ARRAY[$2,$3]::uuid[] WHERE topic_id=$1")
        .bind(topic)
        .bind(item)
        .bind(hidden)
        .execute(&f.su)
        .await
        .unwrap();
    let index = call(&worker, &ctx, TOPICS, json!({})).await;
    let visible = |index: &PrivateToolCallDisposition| {
        entries(index)
            .into_iter()
            .find(|row| row["label"] == LABEL)
            .unwrap()
    };
    assert_eq!(visible(&index)["count"], 2);
    assert_eq!(visible(&index)["summary"], SUMMARY);
    sqlx::query("UPDATE membership SET left_at=now() WHERE channel_id=$1 AND member_id=$2")
        .bind(inaccessible)
        .bind(f.reader)
        .execute(&f.su)
        .await
        .unwrap();
    let index = call(&worker, &ctx, TOPICS, json!({})).await;
    assert_eq!(visible(&index)["count"], 1);
    assert_eq!(visible(&index)["summary"], Value::Null);
    let found = call(
        &worker,
        &ctx,
        SEARCH,
        json!({"query":QUERY,"topic_id":topic}),
    )
    .await;
    assert_eq!(entries(&found).len(), 1);
    assert_eq!(entries(&found)[0]["ref"], json!(item));
    assert!(!found.output_str().contains("숨은항목"));
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_shared_budget_across_both_tools_and_simultaneous_calls() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    let worker = f.worker(true, Arc::new(MockChatProvider::echo()));
    let source = f.evidence(f.home).await;
    for n in 0..11 {
        f.item(
            f.home,
            source,
            &format!("{QUERY} {n}"),
            &format!("주제번호{n}"),
            n,
        )
        .await;
    }
    let ctx = f.run(f.reader, f.home).await;
    let search = call(&worker, &ctx, SEARCH, json!({"query":QUERY})).await;
    let topics = call(&worker, &ctx, TOPICS, json!({})).await;
    assert_eq!(entries(&search).len(), 10);
    assert_eq!(entries(&topics).len(), 10);
    assert!(!search.output_str().contains(&format!("{QUERY} 10")));
    assert!(!topics.output_str().contains("주제번호10"));
    let (a, b) = tokio::join!(
        call(&worker, &ctx, SEARCH, json!({"query":QUERY})),
        call(&worker, &ctx, TOPICS, json!({}))
    );
    assert_eq!([&a, &b].iter().filter(|d| d.code() == "ok").count(), 1);
    assert_eq!(
        [&a, &b]
            .iter()
            .filter(|d| d.code() == "conflict" && d.output_str().is_empty())
            .count(),
        1
    );
    let total: usize = [search, topics, a, b]
        .iter()
        .map(|r| r.output_str().chars().count())
        .sum();
    assert!(total <= 6000);
    let log: (i64, i64) =
        sqlx::query_as("SELECT count(*),sum(result_chars) FROM mem_tool_call WHERE run_id=$1")
            .bind(ctx.run_id)
            .fetch_one(&f.su)
            .await
            .unwrap();
    assert_eq!(log, (3, total as i64));

    // Five whole lines fill exactly 3,000 scalar values, including JSON and both delimiters.
    let row = json!({"ref":Uuid::nil(),"channel_id":f.home,"text":""});
    let fixed = format!("<untrusted_memory tool=\"{SEARCH}\">\n</untrusted_memory>")
        .chars()
        .count()
        + 5 * (row.to_string().chars().count() + 1);
    let room = 3000 - fixed;
    let word = "글".repeat(200);
    for n in 0..6 {
        let size = room / 5 + usize::from((n as usize) < room % 5);
        let body = format!("{word}{n}{}", "자".repeat(size - 201));
        f.item(f.home, source, &body, "긴 항목", n).await;
    }
    let full = f.run(f.reader, f.home).await;
    for _ in 0..2 {
        let result = call(&worker, &full, SEARCH, json!({"query":word})).await;
        assert_eq!(entries(&result).len(), 5);
        assert_eq!(result.output_str().chars().count(), 3000);
        assert!(!result.output_str().contains(&format!("{word}5")));
    }
    let denied = call(&worker, &full, TOPICS, json!({})).await;
    assert_eq!((denied.code(), denied.output_str()), ("conflict", ""));
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mem_run_read_scope WHERE run_id=$1 AND kind='item' AND source='tool'",
    )
    .bind(full.run_id)
    .fetch_one(&f.su)
    .await
    .unwrap();
    assert_eq!(count, 5);
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_refusals_and_disabled_names_stay_private() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    f.sample().await;
    let worker = f.worker(false, Arc::new(MockChatProvider::echo()));
    let ctx = f.run(f.reader, f.home).await;
    let defs = worker
        .resolve_private_tools_for_run(f.ws, ctx.run_id, &[SEARCH.into(), TOPICS.into()], false)
        .await;
    assert_eq!(defs.iter().map(|d| d.name).collect::<Vec<_>>(), [SEARCH]);
    let before = f.business_rows().await;
    for args in [
        json!({"query":QUERY,"period":"1d"}),
        json!({"query":"글".repeat(201)}),
    ] {
        let denied = call(&worker, &ctx, SEARCH, args).await;
        assert_eq!(
            (denied.code(), denied.output_str()),
            ("invalid_arguments", "")
        );
    }
    let index = call(&worker, &ctx, TOPICS, json!({})).await;
    assert_eq!((index.code(), index.output_str()), ("not_authorized", ""));
    assert_eq!(before, f.business_rows().await);
    f.assert_private(ctx.run_id).await;
    let fresh = f.run(f.reader, f.home).await;
    let before = f.business_rows().await;
    let off = worker
        .dispatch_private_tool_call(&fresh, &probe_call(SEARCH, json!({"query":QUERY})), &[])
        .await
        .unwrap();
    assert!(matches!(off, PrivateToolCallDisposition::NotEnabled { .. }));
    assert_eq!(off.output_str(), "");
    assert_eq!(before, f.business_rows().await);
    f.assert_private(fresh.run_id).await;
    let rows: Vec<(String, i32, i32)> = sqlx::query_as(
        "SELECT code, result_count, result_chars FROM mem_tool_call \
         WHERE workspace_id=$1 ORDER BY code",
    )
    .bind(f.ws)
    .fetch_all(&f.su)
    .await
    .unwrap();
    assert_eq!(
        rows,
        [
            "invalid_arguments",
            "invalid_arguments",
            "not_authorized",
            "not_authorized"
        ]
        .map(|code| (code.to_owned(), 0, 0))
    );
    let refs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mem_run_read_scope WHERE workspace_id=$1 AND source='tool'",
    )
    .bind(f.ws)
    .fetch_one(&f.su)
    .await
    .unwrap();
    assert_eq!(refs, 0);
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_real_search_twice_counts_two_and_only_reaches_model() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    settle_residual_worker_jobs(&f.su).await;
    f.sample().await;
    let (run, msg, seq) =
        create_human_mention_run(&f.wp, f.ws, f.home, f.reader, f.agent, "표본 요청").await;
    let provider = Arc::new(HookedScriptedProvider::new(vec![
        (None, tool_call_completion(SEARCH, json!({"query":QUERY}))),
        (None, tool_call_completion(SEARCH, json!({"query":QUERY}))),
        (None, text_completion("확인했어요.")),
    ]));
    let worker = f.worker(true, provider.clone());
    enqueue_worker_job(
        &f.wp,
        f.ws,
        f.home,
        f.agent,
        f.reader,
        run,
        Some(msg),
        Some(seq),
        "표본 요청",
        &[SEARCH],
    )
    .await;
    worker.drain_once().await.unwrap();
    let requests = provider.observed();
    assert_eq!(requests.len(), 3);
    assert!(requests[0].momo_tools.iter().any(|def| def.name == SEARCH));
    assert!(!requests[0].momo_tools.iter().any(|def| def.name == TOPICS));
    let turns: Vec<_> = requests[2]
        .messages
        .iter()
        .filter(|m| m.content.contains(RESULT))
        .collect();
    assert_eq!(turns.len(), 2);
    let stats: (i32, i64, i64) = sqlx::query_as(
        "SELECT s.memory_tool_call_count,count(*),sum(c.result_chars) FROM mem_run_stats s \
         JOIN mem_tool_call c USING (workspace_id,run_id) WHERE s.run_id=$1 AND c.tool=$2 AND c.code='ok' \
         GROUP BY s.memory_tool_call_count",
    ).bind(run).bind(SEARCH).fetch_one(&f.su).await.unwrap();
    assert_eq!(
        stats,
        (
            2,
            2,
            turns.iter().map(|m| m.content.chars().count() as i64).sum()
        )
    );
    let messages: Vec<String> = sqlx::query_scalar("SELECT body FROM message WHERE run_id=$1")
        .bind(run)
        .fetch_all(&f.su)
        .await
        .unwrap();
    assert_eq!(messages, ["확인했어요."]);
    f.assert_private(run).await;
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_topics_record_summary_and_label_lineage_items_in_read_scope() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    let worker = f.worker(true, Arc::new(MockChatProvider::echo()));

    // Verify M2: search and topics paths are branched in PL/pgSQL rather than UNION ALL.
    let def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef(\
         'public.mem_tool_candidates(uuid,uuid,uuid,boolean,text,text,uuid,uuid,integer,boolean)'::regprocedure)",
    )
    .fetch_one(&f.su)
    .await
    .unwrap();
    assert!(def.contains("IF p_tool = 'oort_memory_search' THEN"));
    assert!(!def.contains("WHERE p_tool = 'oort_memory_topics'"));

    // Build a 2-level topic tree where root label creator, leaf label creator,
    // second summary item, and representative item are four distinct items with
    // four distinct evidence messages.
    let root_msg = f.evidence(f.home).await;
    let (root_creator, root_topic) = f
        .item(
            f.home,
            root_msg,
            &format!("{QUERY} 루트근거"),
            "루트주제",
            3,
        )
        .await;
    let child_msg = f.evidence(f.home).await;
    let child_creator = Uuid::new_v4();
    let child_topic = Uuid::new_v4();
    let msg_a = f.evidence(f.home).await;
    let summary_a = Uuid::new_v4();
    let msg_b = f.evidence(f.home).await;
    let summary_b = Uuid::new_v4();

    sqlx::query("UPDATE mem_item SET topic_id=NULL WHERE id=$1")
        .bind(root_creator)
        .execute(&f.su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO mem_topic (id,workspace_id,channel_id,parent_id,depth,label,label_key,created_by_item_id) \
         VALUES ($1,$2,$3,$4,1,$5,$6,$7)",
    )
    .bind(child_topic)
    .bind(f.ws)
    .bind(f.home)
    .bind(root_topic)
    .bind(LABEL)
    .bind(LABEL)
    .bind(child_creator)
    .execute(&f.su)
    .await
    .unwrap();

    for (item_id, msg_id, body, age) in [
        (child_creator, child_msg, format!("{QUERY} 리프근거"), 2),
        (summary_a, msg_a, format!("{QUERY} 요약항목A"), 1),
        (summary_b, msg_b, format!("{QUERY} 요약항목B"), 0),
    ] {
        sqlx::query(
            "INSERT INTO mem_item (id,workspace_id,space_kind,channel_id,topic_id,kind,body,valid_from,recorded_at,content_hash,extractor_version,source_count) \
             VALUES ($1,$2,'channel',$3,$4,'fact',$5,now(),now()-make_interval(days => $6),$7,'test',1)",
        )
        .bind(item_id)
        .bind(f.ws)
        .bind(f.home)
        .bind(child_topic)
        .bind(body)
        .bind(age)
        .bind(item_id.to_string())
        .execute(&f.su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id,item_id,message_id,channel_id) \
             VALUES ($1,$2,$3,$4)",
        )
        .bind(f.ws)
        .bind(item_id)
        .bind(msg_id)
        .bind(f.home)
        .execute(&f.su)
        .await
        .unwrap();
    }

    let saved = mem::with_memory_tx(&f.wp, f.ws, move |conn| {
        Box::pin(async move {
            momo_agent::memory_cons::topic_set_summary(
                conn,
                child_topic,
                SUMMARY,
                &[summary_a, summary_b],
                "fixture",
            )
            .await
        })
    })
    .await
    .unwrap();
    assert!(saved);

    // Run 1: summary is visible -> topic + all 4 items + all 4 evidence messages are recorded.
    let ctx_with_summary = f.run(f.reader, f.home).await;
    let index = call(&worker, &ctx_with_summary, TOPICS, json!({})).await;
    let rows = entries(&index);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["topic_id"], json!(child_topic));
    assert_eq!(rows[0]["count"], 3);
    assert_eq!(rows[0]["summary"], SUMMARY);
    assert_eq!(rows[0]["ref"], json!(summary_b));

    let call_count: i32 = sqlx::query_scalar(
        "SELECT result_count FROM mem_tool_call WHERE run_id=$1 AND tool=$2 AND code='ok'",
    )
    .bind(ctx_with_summary.run_id)
    .bind(TOPICS)
    .fetch_one(&f.su)
    .await
    .unwrap();
    assert_eq!(call_count, 1);

    let mut scope: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT kind, ref_id FROM mem_run_read_scope \
         WHERE run_id=$1 AND source='tool' ORDER BY kind, ref_id",
    )
    .bind(ctx_with_summary.run_id)
    .fetch_all(&f.su)
    .await
    .unwrap();
    scope.sort();
    let mut expected = vec![
        ("topic".to_owned(), child_topic),
        ("item".to_owned(), root_creator),
        ("item".to_owned(), child_creator),
        ("item".to_owned(), summary_a),
        ("item".to_owned(), summary_b),
        ("message".to_owned(), root_msg),
        ("message".to_owned(), child_msg),
        ("message".to_owned(), msg_a),
        ("message".to_owned(), msg_b),
    ];
    expected.sort();
    assert_eq!(scope, expected);

    // Run 2: when one summary item becomes stale so summary is withheld (NULL),
    // mem_topic_summary.item_ids is NOT recorded, while representative + label lineage remain.
    sqlx::query("UPDATE mem_item SET stale=true WHERE id=$1")
        .bind(summary_a)
        .execute(&f.su)
        .await
        .unwrap();
    let ctx_no_summary = f.run(f.reader, f.home).await;
    let index = call(&worker, &ctx_no_summary, TOPICS, json!({})).await;
    let rows = entries(&index);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["summary"], Value::Null);
    assert_eq!(rows[0]["ref"], json!(summary_b));

    let mut scope_no_summary: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT kind, ref_id FROM mem_run_read_scope \
         WHERE run_id=$1 AND source='tool' ORDER BY kind, ref_id",
    )
    .bind(ctx_no_summary.run_id)
    .fetch_all(&f.su)
    .await
    .unwrap();
    scope_no_summary.sort();
    let mut expected_no_summary = vec![
        ("topic".to_owned(), child_topic),
        ("item".to_owned(), root_creator),
        ("item".to_owned(), child_creator),
        ("item".to_owned(), summary_b),
        ("message".to_owned(), root_msg),
        ("message".to_owned(), child_msg),
        ("message".to_owned(), msg_b),
    ];
    expected_no_summary.sort();
    assert_eq!(scope_no_summary, expected_no_summary);
}

#[tokio::test]
#[ignore = "isolated pgvector/pg18 with memory roles"]
async fn t7395_invalid_channel_id_is_invalid_arguments_and_keeps_tools_open() {
    let _guard = test_lock().await;
    let f = Fixture::new().await;
    settle_residual_worker_jobs(&f.su).await;
    f.sample().await;
    let worker = f.worker(true, Arc::new(MockChatProvider::echo()));
    let ctx = f.run(f.reader, f.home).await;

    for (name, args) in [
        (SEARCH, json!({"query": QUERY, "channel_id": "not-a-uuid"})),
        (TOPICS, json!({"channel_id": f.home})),
        (TOPICS, json!({"channel_id": "not-a-uuid"})),
    ] {
        let denied = call(&worker, &ctx, name, args).await;
        assert!(
            matches!(denied, PrivateToolCallDisposition::Executed { .. }),
            "malformed channel_id must be Executed(invalid_arguments), not NotAuthorized: {denied:?}"
        );
        assert_eq!(
            (denied.code(), denied.output_str()),
            ("invalid_arguments", "")
        );
    }
    let call_codes: Vec<String> =
        sqlx::query_scalar("SELECT code FROM mem_tool_call WHERE run_id=$1 ORDER BY recorded_at")
            .bind(ctx.run_id)
            .fetch_all(&f.su)
            .await
            .unwrap();
    assert_eq!(
        call_codes,
        vec![
            "invalid_arguments",
            "invalid_arguments",
            "invalid_arguments"
        ]
    );
    let ledger_codes: Vec<String> = sqlx::query_scalar(
        "SELECT code FROM agent_run_event \
         WHERE run_id=$1 AND kind='tool_call' ORDER BY seq",
    )
    .bind(ctx.run_id)
    .fetch_all(&f.su)
    .await
    .unwrap();
    assert_eq!(
        ledger_codes,
        vec![
            "invalid_arguments",
            "invalid_arguments",
            "invalid_arguments"
        ]
    );

    // Valid UUID of an inaccessible channel stays NotAuthorized (existence hidden).
    let secret_ch = seed_channel(&f.su, f.ws, "private", &[f.other, f.agent]).await;
    let secret_ctx = f.run(f.reader, f.home).await;
    let denied = call(
        &worker,
        &secret_ctx,
        SEARCH,
        json!({"query": QUERY, "channel_id": secret_ch}),
    )
    .await;
    assert!(matches!(
        denied,
        PrivateToolCallDisposition::NotAuthorized { .. }
    ));
    assert_eq!((denied.code(), denied.output_str()), ("not_authorized", ""));

    // Full worker loop: malformed channel_id on turn 1 must NOT strip memory tools from turn 2.
    let (run, msg, seq) =
        create_human_mention_run(&f.wp, f.ws, f.home, f.reader, f.agent, "표본 요청").await;
    let provider = Arc::new(HookedScriptedProvider::new(vec![
        (
            None,
            tool_call_completion(SEARCH, json!({"query": QUERY, "channel_id": "not-a-uuid"})),
        ),
        (None, tool_call_completion(SEARCH, json!({"query": QUERY}))),
        (None, text_completion("확인했어요.")),
    ]));
    let loop_worker = f.worker(true, provider.clone());
    enqueue_worker_job(
        &f.wp,
        f.ws,
        f.home,
        f.agent,
        f.reader,
        run,
        Some(msg),
        Some(seq),
        "표본 요청",
        &[SEARCH, TOPICS],
    )
    .await;
    loop_worker.drain_once().await.unwrap();
    let requests = provider.observed();
    assert_eq!(requests.len(), 3);
    assert!(
        requests[1].momo_tools.iter().any(|def| def.name == SEARCH),
        "malformed channel_id must not strip memory tools from the next turn"
    );
    assert!(
        requests[1].momo_tools.iter().any(|def| def.name == TOPICS),
        "malformed channel_id must not strip other memory tools from the next turn"
    );
    assert!(
        requests[2]
            .messages
            .iter()
            .any(|m| m.content.contains(RESULT)),
        "follow-up valid search in the same run must succeed"
    );
    f.assert_private(run).await;
}
