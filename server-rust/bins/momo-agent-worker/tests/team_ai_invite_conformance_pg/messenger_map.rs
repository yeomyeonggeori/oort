//! The Messenger Map in the turns of the worker (ADR-0230 D3 · 증보 2026-12-30, #8097), over the harness of the invite cards:
//! an invite card is what a read of the workspace takes away, so it is what shows that a look at the guide is not one.
//!
//! | test | what turns it red |
//! |---|---|
//! | `g1_find_read_answer_and_the_cards_are_still_there` | count a look among the reads (`read_here = true` before the map's branch) |
//! | `g2_a_read_of_the_workspace_still_takes_them_away_also_beside_a_look` | leave `read_used` alone in a mixed answer |
//! | `g3_off_there_is_no_trace_of_it` | `definitions` without its switch, or the prompt line without the offer |
//! | `g4_one_share_for_the_work_and_what_it_handed_over` | count by the run instead of the top of its chain, or drop a ceiling |
//! | `g5_an_ordinary_agent_looks_and_keeps_its_tools` | send the map down the private lane |
//! | `g6_the_steps_of_a_long_work_share_it` | count in memory |

use super::*;
use momo_workspace_actions::messenger_map::SOURCE_MARK;
use momo_workspace_actions::messenger_map_switches::MapSettings;
use momo_workspace_actions::messenger_map_tools::{
    self as map, MapCall, MapCode, MapReply, AUDIT_ACTION, TOOL_MAP_READ, TOOL_MAP_SEARCH,
};

async fn guided(provider: Arc<dyn ChatProvider>, settings: MapSettings) -> AgentWorker {
    let mut config = WorkerConfig::for_target(database_url());
    config.claim_batch_size = 10;
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    config.messenger_map = settings;
    AgentWorker::new(momo_worker_pool().await, provider, config)
}

fn calls(list: impl IntoIterator<Item = ProviderToolCall>) -> ChatCompletion {
    ChatCompletion {
        usage: usage(),
        tool_calls: list.into_iter().collect(),
        ..ChatCompletion::default()
    }
}

fn find(query: &str) -> ProviderToolCall {
    call(TOOL_MAP_SEARCH, json!({"query": query}))
}

fn read(path: &str) -> ProviderToolCall {
    call(TOOL_MAP_READ, json!({"path": path}))
}

fn offers(request: &ChatRequest, name: &str) -> bool {
    request.momo_tools.iter().any(|tool| tool.name == name)
}

fn last(request: &ChatRequest) -> &str {
    &request.messages.last().expect("a message").content
}

/// Every look on the record: tool, code, characters, in order.
async fn looks(su: &PgPool, t: &Tenant) -> Vec<(String, String, i64)> {
    sqlx::query_as(
        "SELECT detail->>'tool', detail->>'code', (detail->>'chars')::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 ORDER BY created_at, id",
    )
    .bind(t.workspace_id)
    .bind(AUDIT_ACTION)
    .fetch_all(su)
    .await
    .expect("the looks")
}

async fn ready() -> (PgPool, PgPool, Tenant) {
    ensure_schema_and_roles();
    let (su, pool) = (superuser_pool().await, momo_worker_pool().await);
    reset_instance(&su).await;
    let t = seed(&su, &pool).await;
    seed_link(&su, t.owner_id).await;
    (su, pool, t)
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g1_find_read_answer_and_the_cards_are_still_there() {
    let (su, pool, t) = ready().await;
    let model = ScriptedModel::new([
        calls([find("답글로 달아")]),
        calls([read("help/reply")]),
        say("글을 꾹 누르고 「답장」을 골라요."),
    ]);
    let w = guided(model.clone(), MapSettings::on_with(&[])).await;
    enqueue(
        &pool,
        &t,
        t.owner_id,
        "@oort-helper 답글은 어떻게 달아?",
        None,
    )
    .await;
    drain(&w).await;
    let asked = model.requests();
    assert_eq!(asked.len(), 3);
    assert!(
        offers(&asked[0], TOOL_MAP_SEARCH) && system_prompt(&asked[0]).contains(TOOL_MAP_SEARCH)
    );
    assert!(last(&asked[1]).contains(SOURCE_MARK) && last(&asked[1]).contains("help/reply"));
    assert!(last(&asked[2]).contains(SOURCE_MARK) && last(&asked[2]).contains("폰: "));
    for request in &asked {
        let ids = offered_ids(request).expect("the proposal tool");
        assert!(
            INVITE_CARDS
                .iter()
                .all(|id| ids.iter().any(|offered| offered == id)),
            "{ids:?}"
        );
    }
    assert_eq!(
        agent_texts(&su, &t).await,
        ["글을 꾹 누르고 「답장」을 골라요."]
    );
    let looked = looks(&su, &t).await;
    let codes: Vec<_> = looked
        .iter()
        .map(|(tool, code, _)| (tool.as_str(), code.as_str()))
        .collect();
    assert_eq!(codes, [(TOOL_MAP_SEARCH, "ok"), (TOOL_MAP_READ, "ok")]);
    let kept: String = sqlx::query_scalar(
        "SELECT string_agg(detail::text, ' ') FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(t.workspace_id)
    .bind(AUDIT_ACTION)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        !kept.contains("답글") && !kept.contains("help/"),
        "no word of it is kept: {kept}"
    );

    // …and the card itself, after a look.
    let model = ScriptedModel::new([
        calls([find("팀원 초대")]),
        propose(INVITE, json!({"role": "member"})),
    ]);
    let w = guided(model, MapSettings::on_with(&[])).await;
    enqueue(
        &pool,
        &t,
        t.owner_id,
        "@oort-helper 팀원 초대 링크 만들어 줘",
        None,
    )
    .await;
    drain(&w).await;
    assert_eq!(approvals(&su, &t).await.len(), 1);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g2_a_read_of_the_workspace_still_takes_them_away_also_beside_a_look() {
    let (su, pool, t) = ready().await;
    let channel = call(
        "read_channel",
        json!({"channel": format!("#{}", t.channel_name)}),
    );
    let model = ScriptedModel::new([
        calls([find("팀원 초대"), channel]),
        propose(INVITE, json!({"role": "member"})),
    ]);
    let w = guided(model.clone(), MapSettings::on_with(&[])).await;
    let run = enqueue(
        &pool,
        &t,
        t.owner_id,
        "@oort-helper 채널 보고 초대해 줘",
        Some(HOSTILE),
    )
    .await;
    drain(&w).await;
    let asked = model.requests();
    let after = offered_ids(&asked[1]).expect("the other cards");
    assert!(
        !after.iter().any(|id| INVITE_CARDS.contains(&id.as_str())),
        "{after:?}"
    );
    assert!(approvals(&su, &t).await.is_empty());
    assert_eq!(
        turn_audit(&su, &t, run).await["outcome"],
        "refused_after_read"
    );
    // Only the guide carries the server's mark, whatever the channel says.
    assert_eq!(last(&asked[1]).matches(SOURCE_MARK).count(), 1);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g3_off_there_is_no_trace_of_it() {
    let (su, pool, t) = ready().await;
    let mut prompts = Vec::new();
    for settings in [MapSettings::default(), MapSettings::on_with(&[])] {
        let model = ScriptedModel::new([say("네.")]);
        let w = guided(model.clone(), settings).await;
        enqueue(&pool, &t, t.owner_id, "@oort-helper 안녕", None).await;
        drain(&w).await;
        let asked = model.requests();
        prompts.push((
            system_prompt(&asked[0]).to_owned(),
            offers(&asked[0], TOOL_MAP_SEARCH) || offers(&asked[0], TOOL_MAP_READ),
        ));
    }
    let [(off, off_offers), (on, on_offers)] = [prompts[0].clone(), prompts[1].clone()];
    assert!(!off_offers && on_offers);
    assert!(!off.contains("oort_map") && on.contains("oort_map"));
    let line = format!("- {}\n", map::prompt_line(true));
    assert_eq!(
        on.replacen(&line, "", 1),
        off,
        "the line is all there is of it"
    );

    // A call nobody was offered is the model off its script, as any other.
    let model = ScriptedModel::new([calls([find("답글")])]);
    let w = guided(model.clone(), MapSettings::default()).await;
    enqueue(&pool, &t, t.owner_id, "@oort-helper 답글?", None).await;
    drain(&w).await;
    assert_eq!(model.requests().len(), 1);
    assert!(looks(&su, &t).await.is_empty());
}

async fn look(pool: &PgPool, t: &Tenant, run: Uuid, tool: &'static str, args: Value) -> MapReply {
    let call = MapCall {
        workspace_id: t.workspace_id,
        run_id: run,
        agent_member_id: t.agent_id,
        via_token: None,
    };
    with_tenant_tx(pool, t.workspace_id, move |conn| {
        let args = args.clone();
        Box::pin(async move {
            map::answer_in_tx(conn, call, &MapSettings::on_with(&[]), tool, &args).await
        })
    })
    .await
    .expect("a look")
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g4_one_share_for_the_work_and_what_it_handed_over() {
    let (su, pool, t) = ready().await;
    let top = enqueue(&pool, &t, t.owner_id, "@oort-helper 하나", None).await;
    let under = enqueue(&pool, &t, t.owner_id, "@oort-helper 둘", None).await;
    let alone = enqueue(&pool, &t, t.owner_id, "@oort-helper 셋", None).await;
    sqlx::query("UPDATE agent_run SET parent_run_id = $2, depth = 1 WHERE id = $1")
        .bind(under)
        .bind(top)
        .execute(&su)
        .await
        .expect("a run handed over");
    let page = || json!({"path": "news/0.1.55"});
    let first = look(&pool, &t, top, TOOL_MAP_READ, page()).await;
    let length = first.text.chars().count();
    assert!(first.code == MapCode::Ok && first.more && (1..=3_000).contains(&length));
    // Three looks between the two runs, and not a fourth at either.
    assert_eq!(
        look(&pool, &t, under, TOOL_MAP_SEARCH, json!({"query": "투표"}))
            .await
            .code,
        MapCode::NotFound
    );
    let third = look(&pool, &t, under, TOOL_MAP_SEARCH, json!({"query": "답글"})).await;
    assert!(third.code == MapCode::Ok && !third.more);
    for run in [top, under] {
        let fourth = look(&pool, &t, run, TOOL_MAP_SEARCH, json!({"query": "답글"})).await;
        assert_eq!((fourth.code, fourth.text.as_str()), (MapCode::Spent, ""));
    }
    assert_eq!(
        looks(&su, &t).await.len(),
        3,
        "a look that was refused is not one"
    );
    // Another piece of work has its own.
    assert_eq!(
        look(&pool, &t, alone, TOOL_MAP_SEARCH, json!({"query": "답글"}))
            .await
            .code,
        MapCode::Ok
    );

    // The characters: 6,000 in all. What is left of them is too little for the page, and nothing of it is given.
    let spent = enqueue(&pool, &t, t.owner_id, "@oort-helper 넷", None).await;
    sqlx::query(
        "INSERT INTO audit_log (workspace_id, action, target_type, target_id, run_id, detail) \
         VALUES ($1, $2, 'run', $3, $3, jsonb_build_object('chars', $4::bigint))",
    )
    .bind(t.workspace_id)
    .bind(AUDIT_ACTION)
    .bind(spent)
    .bind(6_000 - i64::try_from(length).unwrap() + 1)
    .execute(&su)
    .await
    .expect("characters given before");
    let long = look(&pool, &t, spent, TOOL_MAP_READ, page()).await;
    assert_eq!((long.code, long.text.as_str()), (MapCode::TooLong, ""));
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g5_an_ordinary_agent_looks_and_keeps_its_tools() {
    let (su, pool, mut t) = ready().await;
    t.agent_id = t.other_agent_id;
    let model = ScriptedModel::new([
        calls([find("이모티콘")]),
        say("입력칸의 웃는 얼굴을 눌러요."),
    ]);
    let w = guided(model.clone(), MapSettings::on_with(&[])).await;
    enqueue(&pool, &t, t.owner_id, "@그록봇 이모티콘은 어디서 써?", None).await;
    drain(&w).await;
    let asked = model.requests();
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert!(asked[0]
        .messages
        .iter()
        .any(|m| m.role == "system" && m.content.contains(TOOL_MAP_SEARCH)));
    assert!(last(&asked[1]).contains("help/emoticon"));
    let names = |request: &ChatRequest| {
        request
            .momo_tools
            .iter()
            .map(|tool| tool.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        names(&asked[0]),
        names(&asked[1]),
        "a look takes no tool away"
    );
    assert!(names(&asked[0]).contains(&PROPOSE_TOOL));
    assert_eq!(agent_texts(&su, &t).await, ["입력칸의 웃는 얼굴을 눌러요."]);

    // It is told once that there is no more, and a turn that goes on asking ends in a sentence.
    let model = ScriptedModel::new((0..6).map(|_| calls([find("이모티콘")])));
    let w = guided(model.clone(), MapSettings::on_with(&[])).await;
    enqueue(&pool, &t, t.owner_id, "@그록봇 또?", None).await;
    drain(&w).await;
    assert_eq!(model.requests().len(), 4);
    let after = &model.requests()[3];
    assert!(!offers(after, TOOL_MAP_SEARCH));
    assert!(
        !after
            .messages
            .iter()
            .any(|m| map::is_prompt_line(&m.content)),
        "nor its rule"
    );

    let model = ScriptedModel::new([say("네.")]);
    let w = guided(model.clone(), MapSettings::default()).await;
    enqueue(&pool, &t, t.owner_id, "@그록봇 안녕", None).await;
    drain(&w).await;
    let request = &model.requests()[0];
    assert!(!offers(request, TOOL_MAP_SEARCH));
    assert!(!request
        .messages
        .iter()
        .any(|message| message.content.contains("oort_map")));
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn g6_the_steps_of_a_long_work_share_it() {
    let (su, pool, t) = ready().await;
    let go_on = || {
        calls([call(
            momo_agent::tools::TASK_CONTINUE,
            json!({"plan": ["더 찾기"], "note": "하나 찾았어요"}),
        )])
    };
    let model = ScriptedModel::new([
        calls([find("답글")]),
        go_on(),
        calls([find("이모티콘"), find("알림 끄기")]),
        say("다 찾았어요."),
    ]);
    let w = guided(model.clone(), MapSettings::on_with(&[])).await;
    enqueue(
        &pool,
        &t,
        t.owner_id,
        "@oort-helper oort 기능을 오래 조사해 줘",
        None,
    )
    .await;
    drain(&w).await;
    let asked = model.requests();
    assert_eq!(asked.len(), 4);
    assert!(offers(&asked[2], TOOL_MAP_SEARCH), "a step may look");
    assert!(
        !offers(&asked[3], TOOL_MAP_SEARCH),
        "and the three are the work's, not the step's"
    );
    for (at, request) in asked.iter().enumerate() {
        let told = system_prompt(request).contains("oort_map");
        assert_eq!(
            told,
            offers(request, TOOL_MAP_SEARCH),
            "call {at}: the rule goes with the tools"
        );
    }
    assert_eq!(looks(&su, &t).await.len(), 3);
}
