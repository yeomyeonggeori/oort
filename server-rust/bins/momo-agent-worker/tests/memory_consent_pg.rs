//! 격리한 PostgreSQL에서 요약을 받은 곳과 실제 근거를 따로 확인해요.
#![allow(dead_code, unused_imports)]
include!("common/memory_harness.rs");

use futures::FutureExt;
use momo_agent_worker::provider::MockChatProvider;
use serde_json::json;

const OPENAI: &str = "https://api.openai.com/v1";
const COMPANY: &str = "host:team-gw.example";

// 설치 기록은 모든 공간이 함께 써요. 시험이 실패해도 원래 값으로 돌려놔요.
async fn check<F: Future<Output = ()>>(test: impl FnOnce(PgPool, PgPool, Fx) -> F) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let before: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT started_at FROM ai_consent_installation")
            .fetch_one(&su)
            .await
            .unwrap();
    sqlx::query("SELECT public.ai_consent_start(true)")
        .execute(&su)
        .await
        .unwrap();
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let done = std::panic::AssertUnwindSafe(test(su.clone(), momo_worker_pool().await, fx))
        .catch_unwind()
        .await;
    sqlx::query("UPDATE ai_consent_installation SET started_at=$1")
        .bind(before)
        .execute(&su)
        .await
        .unwrap();
    reset_instance(&su).await;
    if let Err(e) = done {
        std::panic::resume_unwind(e);
    }
}

async fn decide(su: &PgPool, ws: Uuid, member: Uuid, key: &str, yes: bool) {
    sqlx::query("INSERT INTO ai_consent(workspace_id,member_id,recipient_key,allowed,notice_version,locale,surface)
                 VALUES ($1,$2,$3,$4,1,'ko','settings')
                 ON CONFLICT (workspace_id,member_id,recipient_key) DO UPDATE SET allowed=excluded.allowed")
        .bind(ws).bind(member).bind(key).bind(yes).execute(su).await.unwrap();
}

async fn three(wp: &PgPool, fx: &Fx) -> Vec<Uuid> {
    let mut ids = vec![];
    for (who, text) in [
        (fx.human, "첫째 표식"),
        (fx.human_b, "둘째 표식"),
        (fx.human_b, "셋째 표식"),
    ] {
        ids.push(post(wp, fx, who, text).await.0);
    }
    ids
}

fn summary_config() -> WorkerConfig {
    let mut cfg = memory_config();
    // 열흘 전 글이 일간 요약 범위에 들어가고, 그 주가 언제나 끝나 있게 해요.
    cfg.memory.rollup_days = 14;
    cfg
}

async fn past(su: &PgPool, fx: &Fx) {
    sqlx::query("UPDATE message SET created_at=date_trunc('day',now())-interval '10 days'+interval '10 hours'
                 WHERE channel_id=$1").bind(fx.channel).execute(su).await.unwrap();
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn window_and_items_use_only_allowed_evidence() {
    check(|su, wp, fx| async move {
        let other = new_member(&su, fx.ws, "human", "아직").await;
        let ch = new_channel(
            &su,
            fx.ws,
            "public",
            &[fx.human, fx.human_b, fx.agent, other],
        )
        .await;
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        decide(&su, fx.ws, fx.human_b, COMPANY, false).await;
        let mut ids = vec![];
        for (who, text) in [
            (fx.human, "허락 표식"),
            (fx.human_b, "거절 표식"),
            (other, "미응답 표식"),
            (fx.agent, "지난 답"),
            (fx.agent, "웹훅 표식"),
            (fx.human, "서버 표식"),
        ] {
            ids.push(post_in(&wp, fx.ws, ch, who, text).await.0);
        }
        sqlx::query("UPDATE message SET props='{\"source\":\"external_webhook\"}' WHERE id=$1")
            .bind(ids[4])
            .execute(&su)
            .await
            .unwrap();
        sqlx::query("UPDATE message SET sent_via='server_template' WHERE id=$1")
            .bind(ids[5])
            .execute(&su)
            .await
            .unwrap();
        let reply = json!({"summary":"결정", "items":[
            {"kind":"decision","text":"배포는 금요일에 해요","evidence":[1],"confidence":0.9},
            {"kind":"fact","text":"보지 못한 글의 내용이에요","evidence":[2],"confidence":0.9}
        ]})
        .to_string();
        let mock = Arc::new(MockChatProvider::scripted([("", reply)]));
        let stats = AgentWorker::new(wp, mock.clone(), summary_config())
            .summary_sweep()
            .await;
        assert_eq!(
            (stats.windows, stats.items_added, stats.items_dropped),
            (1, 1, 1),
            "{stats:?}"
        );
        let calls = mock.calls();
        assert_eq!(calls.len(), 1);
        let prompt = &calls[0].messages[1].content;
        assert!(
            prompt.contains("[1] 김철수(사람): 허락 표식")
                && prompt.contains("[4] hermes(에이전트): 지난 답")
        );
        for omitted in ["거절", "미응답", "웹훅", "서버", "박영희", "아직"] {
            assert!(!prompt.contains(omitted), "{prompt}");
        }
        let rows = digests(&su, ch).await;
        assert_eq!(
            evidence_of(&su, rows[0].get("id")).await,
            sorted(vec![ids[0], ids[3]])
        );
        let item: Vec<Uuid> = sqlx::query_scalar(
            "SELECT message_id FROM mem_evidence WHERE workspace_id=$1 AND item_id IS NOT NULL",
        )
        .bind(fx.ws)
        .fetch_all(&su)
        .await
        .unwrap();
        assert_eq!(item, [ids[0]]);
        assert_eq!(cursor_of(&su, ch).await, Some((6, true)));
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn empty_window_advances_without_a_call_and_isolates_workspaces() {
    check(|su, wp, fx| async move {
        let other = seed(&su).await;
        decide(&su, other.ws, other.human, COMPANY, true).await;
        decide(&su, fx.ws, fx.human_b, COMPANY, false).await;
        three(&wp, &fx).await;
        let mock = Recorder::new();
        let mut cfg = summary_config();
        cfg.memory.window_max_messages = 3;
        let worker = worker_with(&mock, cfg).await;
        let stats = worker.summary_sweep().await;
        assert_eq!((stats.llm_calls, mock.count(), stats.failures), (0, 0, 0));
        assert_eq!(cursor_of(&su, fx.channel).await, Some((3, true)));
        assert_eq!(tokens_used_today(&su, fx.ws).await, 0);
        assert!(digests(&su, fx.channel).await.is_empty());
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        let ids = three(&wp, &fx).await;
        worker.summary_state().forget_channels();
        assert_eq!(worker.summary_sweep().await.windows, 1);
        assert!(mock.prompt(0).contains("[4] ") && !mock.prompt(0).contains("[1] "));
        assert_eq!(
            evidence_of(&su, digests(&su, fx.channel).await[0].get("id")).await,
            [ids[0]]
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn later_consent_enters_the_next_regeneration_and_thread() {
    check(|su, wp, fx| async move {
        let ids = three(&wp, &fx).await;
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        for who in [fx.human_b, fx.human, fx.human_b] {
            post_reply(
                &wp,
                &fx,
                ids[1],
                who,
                if who == fx.human {
                    "남은 답글"
                } else {
                    "뺀 답글"
                },
            )
            .await;
        }
        let mock = Recorder::new();
        let worker = worker_with(&mock, summary_config()).await;
        let stats = worker.summary_sweep().await;
        assert_eq!((stats.windows, stats.threads), (1, 1), "{stats:?}");
        assert!(
            mock.prompt(1).contains("남은 답글")
                && !mock.prompt(1).contains("뺀 답글")
                && !mock.prompt(1).contains("둘째")
        );
        let digest: Uuid = sqlx::query_scalar(
            "SELECT id FROM mem_digest WHERE channel_id=$1 AND thread_root_id IS NULL",
        )
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(evidence_of(&su, digest).await, [ids[0]]);
        decide(&su, fx.ws, fx.human_b, COMPANY, true).await;
        sqlx::query("UPDATE mem_digest SET stale=true WHERE id=$1")
            .bind(digest)
            .execute(&su)
            .await
            .unwrap();
        worker.summary_state().forget_channels();
        assert_eq!(worker.summary_sweep().await.regenerated, 1);
        assert!(mock.prompt(2).contains("둘째 표식"));
        assert_eq!(evidence_of(&su, digest).await, sorted(ids));
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn mixed_child_is_rebuilt_and_only_used_evidence_reaches_day_and_week() {
    check(|su, wp, fx| async move {
        let ids = three(&wp, &fx).await;
        for _ in 0..3 {
            post(&wp, &fx, fx.human_b, "전부 빠질 창").await;
        }
        for person in [fx.human, fx.human_b] {
            decide(&su, fx.ws, person, COMPANY, true).await;
        }
        let mut cfg = summary_config();
        cfg.memory.window_max_messages = 3;
        let old = Recorder::new();
        *old.reply.lock().unwrap_or_else(|e| e.into_inner()) = Some("섞인 옛 요약".into());
        assert_eq!(
            worker_with(&old, cfg.clone())
                .await
                .summary_sweep()
                .await
                .windows,
            2
        );
        past(&su, &fx).await;
        decide(&su, fx.ws, fx.human_b, COMPANY, false).await;
        let mock = Recorder::new();
        let stats = worker_with(&mock, cfg).await.summary_sweep().await;
        assert_eq!(
            (stats.regenerated, stats.rollups, mock.count()),
            (1, 2, 3),
            "{stats:?}"
        );
        assert!(mock.prompt(0).contains("첫째 표식") && !mock.prompt(0).contains("둘째"));
        assert!(mock.prompt(1).contains("일간") && mock.prompt(1).contains("요약 #1"));
        assert!(mock.prompt(2).contains("주간") && mock.prompt(2).contains("요약 #2"));
        let rows = digests(&su, fx.channel).await;
        let mut child: Uuid = rows
            .iter()
            .find(|r| r.get::<String, _>("level") == "window" && r.get::<i64, _>("to_seq") == 3)
            .unwrap()
            .get("id");
        assert_eq!(evidence_of(&su, child).await, [ids[0]]);
        for (n, level) in [(1, "day"), (2, "week")] {
            assert!(!mock.prompt(n).contains("섞인 옛 요약"));
            let row = rows
                .iter()
                .find(|r| r.get::<String, _>("level") == level)
                .unwrap();
            assert_eq!(row.get::<Vec<Uuid>, _>("source_digest_ids"), [child]);
            child = row.get("id");
            assert_eq!(evidence_of(&su, child).await, [ids[0]]);
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn rebuild_respects_the_daily_cap() {
    check(|su, wp, fx| async move {
        three(&wp, &fx).await;
        for person in [fx.human, fx.human_b] {
            decide(&su, fx.ws, person, COMPANY, true).await;
        }
        assert_eq!(
            worker_with(&Recorder::new(), summary_config())
                .await
                .summary_sweep()
                .await
                .windows,
            1
        );
        past(&su, &fx).await;
        decide(&su, fx.ws, fx.human_b, COMPANY, false).await;
        let used = tokens_used_today(&su, fx.ws).await;
        let mut cfg = summary_config();
        cfg.memory.daily_token_cap = used + 1;
        let mock = Recorder::new();
        let stats = worker_with(&mock, cfg).await.summary_sweep().await;
        assert!(stats.cap_reached > 0, "{stats:?}");
        assert_eq!(mock.count(), 0);
        assert_eq!(tokens_used_today(&su, fx.ws).await, used);
        assert_eq!(digests(&su, fx.channel).await.len(), 1);
    })
    .await;
}

async fn wait_for_reservation(su: &PgPool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
                         AND wait_event_type='Lock' AND query LIKE '%mem_reserve_tokens%')",
            )
            .fetch_one(su)
            .await
            .unwrap();
            if waiting {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn revocation_while_reserving_cancels_the_send() {
    check(|su, wp, fx| async move {
        three(&wp, &fx).await;
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        let mock = Recorder::new();
        let worker = worker_with(&mock, summary_config()).await;
        let mut hold = su.begin().await.unwrap();
        sqlx::query("LOCK TABLE mem_usage IN SHARE MODE")
            .execute(&mut *hold)
            .await
            .unwrap();
        let revoke = async {
            wait_for_reservation(&su).await;
            decide(&su, fx.ws, fx.human, COMPANY, false).await;
            hold.commit().await.unwrap();
        };
        let (stats, ()) = tokio::join!(worker.summary_sweep(), revoke);
        assert_eq!(
            (stats.retries, mock.count(), stats.failures),
            (1, 0, 0),
            "{stats:?}"
        );
        assert_eq!(tokens_used_today(&su, fx.ws).await, 0);
        assert_eq!(cursor_of(&su, fx.channel).await, Some((3, true)));
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn retry_uses_the_company_of_the_new_hop() {
    check(change_hop).await;
}

async fn switch_on_first_call(su: &PgPool, owner: Uuid, edit: Option<Uuid>) -> Arc<Recorder> {
    let url = OPENAI;
    let hop = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
    momo_settings::replace_chain(
        &mut su.acquire().await.unwrap(),
        &[(1, url.to_string(), hop, "external-hermes".to_string(), true)],
        owner,
    )
    .await
    .unwrap();
    let mock = Recorder::new();
    let pool = su.clone();

    let hook: Hook = Arc::new(move |n| {
        let pool = pool.clone();
        Box::pin(async move {
            if n == 1 {
                // 재시도 시험에서만 글을 고쳐요. 부모 요약 시험은 키 교체만으로 다시 읽어야 해요.
                if let Some(id) = edit {
                    sqlx::query(
                        "UPDATE message SET edited_at=clock_timestamp(),body='고친 첫째' WHERE id=$1",
                    )
                    .bind(id)
                    .execute(&pool)
                    .await
                    .unwrap();
                }
                upsert_default_ai(
                    &mut pool.acquire().await.unwrap(),
                    DefaultAiRole::Summary,
                    1,
                    &redacted_endpoint_label(url),
                    Some("gpt-4o"),
                    owner,
                )
                .await
                .unwrap();
            }
        })
    });
    *mock.hook.lock().unwrap_or_else(|e| e.into_inner()) = Some(hook);
    mock
}

async fn change_hop(su: PgPool, wp: PgPool, fx: Fx) {
    let ids = three(&wp, &fx).await;
    decide(&su, fx.ws, fx.human, COMPANY, true).await;
    decide(&su, fx.ws, fx.human_b, "company:openai", true).await;
    let mock = switch_on_first_call(&su, fx.human, Some(ids[0])).await;
    let stats = worker_with(&mock, summary_config())
        .await
        .summary_sweep()
        .await;
    assert_eq!((stats.retries, mock.count()), (1, 2), "{stats:?}");
    assert!(mock.prompt(0).contains("첫째") && !mock.prompt(0).contains("둘째"));
    assert_eq!(mock.base_url(0), HEAD_URL);
    assert_eq!(mock.base_url(1), OPENAI);
    assert_eq!(mock.model(1), "gpt-4o");
    assert!(mock.prompt(1).contains("둘째") && !mock.prompt(1).contains("첫째"));
    let digest = digests(&su, fx.channel).await[0].get("id");
    assert_eq!(evidence_of(&su, digest).await, sorted(ids[1..].to_vec()));
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn installation_off_workspace_off_and_asking_keep_every_byte() {
    check(compare_bytes).await;
}

async fn compare_bytes(su: PgPool, wp: PgPool, fx: Fx) {
    sqlx::query("UPDATE ai_consent_installation SET started_at=NULL")
        .execute(&su)
        .await
        .unwrap();
    let mock = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(wp.clone(), mock.clone(), summary_config());
    let mut original = None;
    for step in 0..3 {
        if step == 1 {
            sqlx::query("SELECT public.ai_consent_start(true)")
                .execute(&su)
                .await
                .unwrap();
        }
        if step == 2 {
            with_tenant_tx(&su, fx.ws, move |conn| {
                Box::pin(async move {
                    sqlx::query(
                        "UPDATE workspace SET ai_consent_mode='asking',
                            ai_consent_on_at=now()+interval '1 day' WHERE id=$1",
                    )
                    .bind(fx.ws)
                    .execute(conn)
                    .await?;
                    Ok(())
                })
            })
            .await
            .unwrap();
        }
        let ch = new_channel(&su, fx.ws, "public", &[fx.human, fx.human_b, fx.agent]).await;
        for (who, text) in [
            (fx.human, "가  나"),
            (fx.human_b, "글과 줄\n바꿈"),
            (fx.agent, "지난 답"),
        ] {
            post_in(&wp, fx.ws, ch, who, text).await;
        }
        let date: chrono::NaiveDate = sqlx::query_scalar(
                "SELECT (created_at AT TIME ZONE 'UTC')::date FROM message WHERE channel_id=$1 AND seq=1"
            )
                .bind(ch).fetch_one(&su).await.unwrap();
        let stats = worker.summary_sweep().await;
        assert_eq!(stats.windows, 1, "{stats:?}");
        let calls = mock.calls();
        let messages = &calls[step].messages;
        let expected = format!(
            "이 대화는 {date} 에 오간 것입니다. 다음 대화를 요약하고 기억할 항목을 골라 주세요.\n\
                 <대화>\n[1] 김철수(사람): 가  나\n[2] 박영희(사람): 글과 줄 / 바꿈\n\
                 [3] hermes(에이전트): 지난 답\n</대화>"
        );
        assert_eq!(messages[1].content.as_bytes(), expected.as_bytes());
        let system = momo_agent_worker::extract::SYSTEM_WINDOW_ITEMS;
        assert_eq!(messages[0].content.as_bytes(), system.as_bytes());
        assert_eq!(&*original.get_or_insert_with(|| messages.clone()), messages);
        assert_eq!(
            evidence_of(&su, digests(&su, ch).await[0].get("id"))
                .await
                .len(),
            3
        );
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn weekly_regeneration_rebuilds_a_mixed_day_first() {
    check(|su, wp, fx| async move {
        let ids = three(&wp, &fx).await;
        past(&su, &fx).await;
        for member in [fx.human, fx.human_b] {
            decide(&su, fx.ws, member, COMPANY, true).await;
        }
        let old = Recorder::new();
        *old.reply.lock().unwrap_or_else(|e| e.into_inner()) = Some("철회 전 요약".into());
        let stats = worker_with(&old, summary_config())
            .await
            .summary_sweep()
            .await;
        assert_eq!(stats.rollups, 2, "{stats:?}");
        decide(&su, fx.ws, fx.human_b, COMPANY, false).await;
        sqlx::query("UPDATE mem_digest SET stale=true WHERE channel_id=$1 AND level='week'")
            .bind(fx.channel)
            .execute(&su)
            .await
            .unwrap();
        let mock = Recorder::new();
        let stats = worker_with(&mock, summary_config())
            .await
            .summary_sweep()
            .await;
        assert_eq!(
            (stats.regenerated, stats.failures, mock.count()),
            (3, 0, 3),
            "{stats:?}"
        );
        for i in 0..3 {
            let prompt = mock.prompt(i);
            assert!(
                !prompt.contains("철회 전") && !prompt.contains("둘째") && !prompt.contains("셋째")
            );
        }
        assert!(mock.prompt(1).contains("요약 #1") && mock.prompt(2).contains("요약 #2"));
        let rows = digests(&su, fx.channel).await;
        assert_eq!(rows.len(), 3);
        for row in rows {
            assert_eq!(evidence_of(&su, row.get("id")).await, [ids[0]]);
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn cap_stops_at_the_second_window_and_next_pass_saves_all_evidence() {
    check(|su, wp, fx| async move {
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        let mut ids = Vec::new();
        for text in ["첫 창", &"긴 글".repeat(300), "남은 창", "다음 날"] {
            for _ in 0..3 {
                ids.push(post(&wp, &fx, fx.human, text).await.0);
            }
        }
        let mut cfg = summary_config();
        cfg.memory.window_max_messages = 3;
        cfg.memory.windows_per_channel = 4;
        cfg.memory.rollup_days = 21;
        cfg.memory.backfill_days = 21;
        cfg.memory.extract_items = false;
        let old = worker_with(&Recorder::new(), cfg.clone()).await;
        assert_eq!(old.summary_sweep().await.windows, 4);
        // 지지난 주 월·화로 묶어 다음 날과 주간 요약까지 중단되는지 봐요.
        sqlx::query(
            "UPDATE message SET created_at=date_trunc('week',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '14 days'
                     + CASE WHEN seq > 9 THEN interval '1 day' ELSE interval '0' END
                     + interval '10 hours' WHERE channel_id=$1",
        )
        .bind(fx.channel)
        .execute(&su)
        .await
        .unwrap();
        let mut limited = cfg.clone();
        // 짧은 창과 부모는 들어가지만 긴 둘째 창은 들어가지 않아요.
        limited.memory.daily_token_cap = tokens_used_today(&su, fx.ws).await + 2200;
        let mock = Recorder::new();
        let stats = worker_with(&mock, limited).await.summary_sweep().await;
        let rows = digests(&su, fx.channel).await;
        assert!(
            rows.iter().all(|r| r.get::<String, _>("level") == "window"),
            "{stats:?}"
        );
        assert_eq!(
            (stats.cap_reached, stats.regenerated, mock.count()),
            (1, 1, 1),
            "{stats:?}"
        );
        assert!(mock.prompt(0).contains("첫 창"));

        let stats = worker_with(&mock, cfg).await.summary_sweep().await;
        assert_eq!((stats.rollups, stats.failures), (3, 0), "{stats:?}");
        let rows = digests(&su, fx.channel).await;
        let day = rows
            .iter()
            .find(|r| r.get::<String, _>("level") == "day" && r.get::<i64, _>("to_seq") == 9)
            .unwrap();
        assert_eq!(day.get::<Vec<Uuid>, _>("source_digest_ids").len(), 3);
        assert_eq!(
            evidence_of(&su, day.get("id")).await,
            sorted(ids[..9].to_vec())
        );
        let week = rows
            .iter()
            .find(|r| r.get::<String, _>("level") == "week")
            .unwrap();
        assert_eq!(evidence_of(&su, week.get("id")).await, sorted(ids));
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn empty_children_drop_stale_week_and_day_without_rechecking() {
    check(|su, wp, fx| async move {
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        three(&wp, &fx).await;
        past(&su, &fx).await;
        let mock = Recorder::new();
        let worker = worker_with(&mock, summary_config()).await;
        assert_eq!(worker.summary_sweep().await.rollups, 2);
        decide(&su, fx.ws, fx.human, COMPANY, false).await;
        for level in ["week", "day"] {
            sqlx::query("UPDATE mem_digest SET stale=true WHERE channel_id=$1 AND level=$2")
                .bind(fx.channel)
                .bind(level)
                .execute(&su)
                .await
                .unwrap();
            if level == "week" {
                let stats = worker.regenerate_channel_stale(fx.ws, fx.channel).await;
                assert_eq!((stats.dropped, stats.failures), (1, 0), "{stats:?}");
                assert_eq!(
                    worker
                        .regenerate_channel_stale(fx.ws, fx.channel)
                        .await
                        .scheduled,
                    0
                );
            } else {
                let stats = worker.summary_sweep().await;
                assert_eq!((stats.dropped, stats.failures), (1, 0), "{stats:?}");
                assert_eq!(worker.summary_sweep().await.channels, 0);
            }
            assert!(digests(&su, fx.channel)
                .await
                .iter()
                .all(|r| r.get::<String, _>("level") != level));
        }
        assert_eq!(mock.count(), 3);
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn rollup_rechecks_the_destination_after_a_child_call() {
    check(|su, wp, fx| async move {
        let ids = three(&wp, &fx).await;
        decide(&su, fx.ws, fx.human, COMPANY, true).await;
        decide(&su, fx.ws, fx.human_b, "company:openai", true).await;
        let old = worker_with(&Recorder::new(), summary_config()).await;
        assert_eq!(old.summary_sweep().await.windows, 1);
        past(&su, &fx).await;
        let mock = switch_on_first_call(&su, fx.human, None).await;
        let stats = worker_with(&mock, summary_config())
            .await
            .summary_sweep()
            .await;
        assert_eq!(
            (stats.retries, stats.rollups, mock.count()),
            (1, 2, 4),
            "{stats:?}"
        );
        assert_eq!(mock.base_url(0), HEAD_URL);
        assert!(mock.prompt(0).contains("첫째"));
        for n in 1..4 {
            assert_eq!(mock.base_url(n), OPENAI);
            assert_eq!(mock.model(n), "gpt-4o");
            assert!(!mock.prompt(n).contains("첫째") && !mock.prompt(n).contains("요약 #1"));
        }
        assert!(mock.prompt(1).contains("둘째") && mock.prompt(2).contains("요약 #2"));
        for row in digests(&su, fx.channel).await {
            assert_eq!(
                evidence_of(&su, row.get("id")).await,
                sorted(ids[1..].to_vec())
            );
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn asking_turns_on_while_reserving_and_only_allowed_messages_are_sent() {
    check(activate_during_reservation).await;
}

async fn activate_during_reservation(su: PgPool, wp: PgPool, fx: Fx) {
    // 이미 있던 공간으로 만든 뒤, 예약이 대기할 때 적용일을 앞당겨요.
    sqlx::query("UPDATE ai_consent_installation SET started_at=clock_timestamp()")
        .execute(&su)
        .await
        .unwrap();
    with_tenant_tx(&su, fx.ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE workspace SET ai_consent_mode='asking',
                 ai_consent_on_at=now()+interval '1 day' WHERE id=$1",
            )
            .bind(fx.ws)
            .execute(&mut *conn)
            .await?;
            let phase: String = sqlx::query_scalar("SELECT public.ai_consent_phase($1)")
                .bind(fx.ws)
                .fetch_one(conn)
                .await?;
            assert_eq!(phase, "asking");
            Ok(())
        })
    })
    .await
    .unwrap();
    let ids = three(&wp, &fx).await;
    decide(&su, fx.ws, fx.human, COMPANY, true).await;
    let mock = Recorder::new();
    // 첫 예약을 환불해야만 거른 입력으로 다시 예약할 수 있어요.
    let mut cfg = summary_config();
    cfg.memory.daily_token_cap = 3000;
    let worker = worker_with(&mock, cfg).await;
    let mut hold = su.begin().await.unwrap();
    sqlx::query("LOCK TABLE mem_usage IN SHARE MODE")
        .execute(&mut *hold)
        .await
        .unwrap();
    let activate = async {
        wait_for_reservation(&su).await;
        sqlx::query("UPDATE workspace SET ai_consent_on_at=clock_timestamp() WHERE id=$1")
            .bind(fx.ws)
            .execute(&mut *hold)
            .await
            .unwrap();
        hold.commit().await.unwrap();
    };
    let (stats, ()) = tokio::join!(worker.summary_sweep(), activate);
    assert_eq!(
        (stats.retries, stats.failures, mock.count()),
        (1, 0, 1),
        "{stats:?}"
    );
    assert!(mock.prompt(0).contains("첫째") && !mock.prompt(0).contains("박영희"));
    assert_eq!(
        evidence_of(&su, digests(&su, fx.channel).await[0].get("id")).await,
        [ids[0]]
    );
    // 사용량 하한은 예약량의 절반이에요. 실제 전송한 입력 한 건만 과금돼요.
    let chars = momo_agent_worker::extract::SYSTEM_WINDOW_ITEMS
        .chars()
        .count()
        + mock.prompt(0).chars().count();
    let estimate = chars.div_ceil(2) as i64
        + i64::from(
            summary_config().memory.max_output_tokens
                + momo_agent_worker::extract::ITEMS_OUTPUT_ALLOWANCE,
        );
    assert_eq!(tokens_used_today(&su, fx.ws).await, (estimate / 2).max(150));
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 실행해요"]
async fn installed_webhook_github_and_server_messages_are_not_agent_replies() {
    check(check_proxy_authors).await;
}

async fn check_proxy_authors(su: PgPool, wp: PgPool, fx: Fx) {
    let hook = new_member(&su, fx.ws, "agent", "웹훅").await;
    let github = new_member(&su, fx.ws, "agent", "깃허브").await;
    let ch = new_channel(&su, fx.ws, "public", &[fx.human, fx.agent, hook, github]).await;
    sqlx::query(
        "WITH audit AS (
                     INSERT INTO audit_log(workspace_id,actor_member_id,action)
                     VALUES ($1,$2,'webhook.issued') RETURNING id
                 ), plugin AS (
                     INSERT INTO workspace_plugin_install(workspace_id,plugin_id,installed_by,installed_audit_id)
                     SELECT $1,'external_webhook',$2,id FROM audit RETURNING id,installed_audit_id
                 )
                 INSERT INTO webhook_installation(workspace_id,channel_id,plugin_install_id,
                     author_member_id,mode,label,created_by,created_audit_id)
                 SELECT $1,$3,id,$4,'raw_json','알림',$2,installed_audit_id FROM plugin",
    )
    .bind(fx.ws)
    .bind(fx.human)
    .bind(ch)
    .bind(hook)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO github_workspace_author(workspace_id,author_member_id) VALUES ($1,$2)",
    )
    .bind(fx.ws)
    .bind(github)
    .execute(&su)
    .await
    .unwrap();
    let kept = post_in(&wp, fx.ws, ch, fx.agent, "지난 답").await.0;
    post_in(&wp, fx.ws, ch, hook, "외부 알림").await;
    post_in(&wp, fx.ws, ch, github, "저장소 알림").await;
    let server = post_in(&wp, fx.ws, ch, fx.agent, "서버 알림").await.0;
    sqlx::query(
        "UPDATE message SET props=jsonb_build_object('source','server.notice') WHERE id=$1",
    )
    .bind(server)
    .execute(&su)
    .await
    .unwrap();
    let mock = Recorder::new();
    let stats = worker_with(&mock, summary_config())
        .await
        .summary_sweep()
        .await;
    assert_eq!((stats.windows, mock.count()), (1, 1), "{stats:?}");
    let prompt = mock.prompt(0);
    assert!(
        prompt.contains("지난 답") && !prompt.contains("알림"),
        "{prompt}"
    );
    assert_eq!(
        evidence_of(&su, digests(&su, ch).await[0].get("id")).await,
        [kept]
    );
}
