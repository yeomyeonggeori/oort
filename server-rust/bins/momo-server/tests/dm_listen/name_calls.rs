//! #8097. Same API, PG and scripted worker as the listening cases.
use super::*;
use team_ai_world::{seed_agent, seed_hosted};

async fn setup(listen: bool) -> World {
    let w = world_of(
        |c| c.dm_listen = listen,
        |s| s.with_dm_listen(listen).with_agent_name_calls(true),
    )
    .await;
    w.sql(&format!(
        "UPDATE member SET display_name = '코메토' WHERE id = '{}'",
        w.helper
    ))
    .await;
    w
}

async fn check(w: &World, message: Uuid, expected: Option<Uuid>) {
    let agents = w
        .all::<Uuid>(
            "SELECT agent_member_id FROM agent_run WHERE trigger_message_id=$1",
            message,
        )
        .await;
    let body = w
        .all::<String>("SELECT body FROM message WHERE id=$1", message)
        .await;
    assert_eq!(agents, expected.into_iter().collect::<Vec<_>>(), "{body:?}");
    let ids = w
        .all::<Value>(
            "SELECT coalesce(props->'mention_member_ids','[]') FROM message WHERE id=$1",
            message,
        )
        .await;
    assert_eq!(
        ids,
        [json!(expected
            .map(momo_messaging::mention_id_token)
            .into_iter()
            .collect::<Vec<_>>())],
        "{body:?}"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn channel_call_echo_retry_and_reply_like_a_tag() {
    let w = setup(false).await;
    let room = w.channel;
    let words = "코메토야, 점심 먹을 국숫집 알아봐 줘";
    let request = json!({"clientMsgId":Uuid::new_v4(),"body":words});
    let first = w.post(&w.me, room, request.clone()).await;
    assert_eq!(w.post(&w.me, room, request).await, first);
    let tagged = w.say(&w.me, room, None, "@oort-helper 검색해 줘").await;
    w.model
        .script([Reply::Say("찾았어요."), Reply::Say("여기 있어요.")]);
    w.drain().await;
    for id in [first, tagged] {
        check(&w, id, Some(w.helper)).await;
        assert_eq!(
            w.all::<String>(
                "SELECT input->>'addressing' FROM agent_run WHERE trigger_message_id=$1",
                id
            )
            .await,
            ["mention"]
        );
        assert_eq!(w.all::<Uuid>("SELECT m.root_id FROM message m JOIN agent_run r ON m.run_id=r.id WHERE r.trigger_message_id=$1", id).await,[id]);
        assert_eq!(w.all::<i64>("SELECT count(*) FROM outbox o JOIN message m ON m.channel_id=o.partition_key AND m.seq=(o.payload->'data'->>'seq')::bigint WHERE m.id=$1 AND o.kind='broadcast' AND o.payload->'data'->>'type'='message.new' AND o.payload#>'{data,payload,props,mention_member_ids}'=m.props->'mention_member_ids'", id).await,[1]);
    }
    assert_eq!(
        w.all::<String>("SELECT body FROM message WHERE id=$1", first)
            .await,
        [words]
    );
    assert_eq!(w.model.requests().len(), 2);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn only_seated_agents_and_no_admission_request() {
    let w = setup(false).await;
    let third = seed_member(&w.su, w.workspace, "human", "하늘", "member").await;
    let dm = w.group(&[w.me.id, w.mate.id, third], false).await;
    let absent = seed_agent(&w.su, w.workspace, "도담", w.me.id).await;
    for room in [dm, w.channel] {
        let id = w.say(&w.me, room, None, "도담아, 확인해 줘").await;
        check(&w, id, None).await;
        assert!(w
            .all::<Uuid>(
                "SELECT agent_member_id FROM dm_agent_admission WHERE trigger_message_id=$1",
                id
            )
            .await
            .is_empty());
    }
    let private = seed_channel(&w.su, w.workspace, &[w.me.id, w.mate.id, absent]).await;
    check(
        &w,
        w.say(&w.me, private, None, "도담아!").await,
        Some(absent),
    )
    .await;
    w.sql(&format!("UPDATE agent SET invocation_scope='owner_only', subscription_harness='codex', personal_agent=true WHERE member_id='{absent}'")).await;
    check(&w, w.say(&w.mate, private, None, "도담아!").await, None).await;
    check(&w, w.say(&w.me, dm, None, "코메토야").await, Some(w.helper)).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn namesake_and_inert_text_never_wake_an_agent() {
    let w = setup(false).await;
    let human = seed_member(&w.su, w.workspace, "human", "코메토", "member").await;
    let namesakes = seed_channel(&w.su, w.workspace, &[w.me.id, human, w.helper]).await;
    check(
        &w,
        w.say(&w.me, namesakes, None, "코메토야, 확인해 줘").await,
        None,
    )
    .await;
    for body in [
        "“코메토야, 도와줘”",
        "> 코메토야\n코메토야",
        "코메토야 @nobody",
        "코메토가 알려 줬어",
    ] {
        check(&w, w.say(&w.me, w.channel, None, body).await, None).await;
    }
    let edited = w.say(&w.me, w.channel, None, "처음 쓴 글").await;
    let (status, answer) = w
        .ask_api(
            Method::PATCH,
            &w.me,
            &format!("/messages/{edited}"),
            json!({"body":"코메토야, 도와줘"}),
        )
        .await;
    assert_eq!(status, 200, "{answer}");
    check(&w, edited, None).await;
    let source = w.written(w.mate.id, w.channel, None, "코메토야").await;
    let quote = w.quote(&w.me, w.channel, source, "이렇게 썼어요").await;
    assert!(!w.triggers().await.contains(&quote));
    check(
        &w,
        w.say(&w.me, w.channel, None, "코메토야, `@nobody`").await,
        None,
    )
    .await;
}

async fn muse(w: &World, owner: Uuid) -> Uuid {
    let handle = seed_hosted(w, w.channel).await;
    set_muse(w, owner, handle).await
}

async fn set_muse(w: &World, owner: Uuid, handle: String) -> Uuid {
    let id =
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM member WHERE workspace_id=$1 AND handle=$2")
            .bind(w.workspace)
            .bind(handle)
            .fetch_one(&w.su)
            .await
            .unwrap();
    w.sql(&format!(
        "UPDATE hosted_agent_connection SET product='muse' WHERE agent_member_id='{id}';
        UPDATE agent SET owner_human_id='{owner}' WHERE member_id='{id}'"
    ))
    .await;
    id
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn product_choice_then_owner_and_only_the_first_call() {
    let w = setup(false).await;
    let a = muse(&w, w.me.id).await;
    let room = w.channel;
    check(&w, w.say(&w.mate, room, None, "뮤즈야").await, Some(a)).await;
    let b = muse(&w, w.mate.id).await;
    w.turn(room, Some(b)).await;
    check(&w, w.say(&w.me, room, None, "뮤즈야").await, Some(b)).await;
    check(
        &w,
        w.say(&w.me, room, None, "코메토야, 뮤즈야").await,
        Some(w.helper),
    )
    .await;
    check(
        &w,
        w.say(&w.me, room, None, "뮤즈야, 코메토야").await,
        Some(b),
    )
    .await;
    check(
        &w,
        w.say(&w.me, room, None, "뮤즈야, @oort-helper").await,
        Some(w.helper),
    )
    .await;
    w.turn(room, None).await;
    check(&w, w.say(&w.me, room, None, "Muse, help").await, Some(a)).await;
    w.sql(&format!(
        "UPDATE agent SET owner_human_id='{}' WHERE member_id='{a}'",
        w.mate.id
    ))
    .await;
    check(&w, w.say(&w.me, room, None, "뮤즈야").await, None).await;
    check(&w, w.say(&w.mate, room, None, "뮤즈야").await, None).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn listening_does_not_take_a_second_turn() {
    let w = setup(true).await;
    w.sql("DELETE FROM dm_listen_due").await;
    let two = w.listened_to().await;
    let third = seed_member(&w.su, w.workspace, "human", "하늘", "member").await;
    let three = w.group(&[w.me.id, w.mate.id, third], true).await;
    for room in [two, three] {
        w.model.script([Reply::Say("답했어요.")]);
        let call = w.say(&w.me, room, None, "코메토야, 점심은?").await;
        assert!(
            w.marked(room).await.is_empty(),
            "called line marked for listening"
        );
        assert_eq!(w.hear().await, 0);
        assert_eq!(w.called_turns(room).await, 1);
        assert!(w.turns(room).await.is_empty());
        assert!(w.triggers().await.contains(&call));
    }
    let fresh = w.listened_to().await;
    let plain = w.say(&w.me, fresh, None, "코메토야").await;
    assert_eq!(
        w.marked(fresh).await,
        [plain],
        "the existing two-person rule still needs words"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn off_preserves_tags_and_small_dms() {
    let w = world().await;
    let text = "oort-helper, 확인해 줘";
    check(&w, w.say(&w.me, w.channel, None, text).await, None).await;
    check(
        &w,
        w.say(&w.me, w.channel, None, "@oort-helper 확인해 줘")
            .await,
        Some(w.helper),
    )
    .await;
    let third = seed_member(&w.su, w.workspace, "human", "하늘", "member").await;
    let three = w.group(&[w.me.id, w.mate.id, third], false).await;
    check(&w, w.say(&w.me, three, None, text).await, None).await;
    let two = w.couple(false).await;
    let call = w.say(&w.me, two, None, text).await;
    assert!(w.triggers().await.contains(&call));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_unapproved_hosted_call_waits_for_the_same_card() {
    let w = setup(false).await;
    let id = muse(&w, w.me.id).await;
    let room = seed_channel(&w.su, w.workspace, &[w.me.id, id]).await;
    let call = w.say(&w.me, room, None, "뮤즈야, 확인해 줘").await;
    check(&w, call, Some(id)).await;
    assert_eq!(w.all::<i64>("SELECT count(*) FROM approval a JOIN agent_run r ON r.id=a.run_id WHERE r.trigger_message_id=$1 AND a.payload->>'origin'='server_in_place'",call).await,[1]);
    assert!(w.waiting_jobs(id).await.is_empty());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_folded_name_call_keeps_its_addressee_after_a_change_of_speaker() {
    let w = setup(false).await;
    let invited = team_ai_world::seed_hosted_via(&w, w.channel, "invite").await;
    let first = set_muse(&w, w.me.id, invited).await;
    let other = muse(&w, w.mate.id).await;
    let room = w.channel;
    let root = w.say(&w.me, room, None, "점심은요?").await;
    let trigger = w.say(&w.me, room, Some(root), "뮤즈야, 찾아 줘").await;
    check(&w, trigger, Some(first)).await;
    let folded = w.say(&w.me, room, Some(root), "뮤즈야, 여기도 봐 줘").await;
    assert_eq!(w.triggers_of(first).await, [trigger]);
    w.turn(room, Some(other)).await;
    w.delete(&w.me, trigger).await;
    check(&w, folded, Some(first)).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_list_includes_visible_agents_outside_the_room() {
    let w = setup(false).await;
    let outside = seed_agent(&w.su, w.workspace, "도담", w.me.id).await;
    for body in ["코메토, 도담 중에 누가 해?", "코메토, 도담, 안녕"] {
        check(&w, w.say(&w.me, w.channel, None, body).await, None).await;
    }
    check(
        &w,
        w.say(&w.me, w.channel, None, "코메토, 도담한테 물어봐")
            .await,
        Some(w.helper),
    )
    .await;
    w.sql(&format!("UPDATE agent SET invocation_scope='owner_only', subscription_harness='codex', personal_agent=true WHERE member_id='{outside}'")).await;
    check(
        &w,
        w.say(&w.mate, w.channel, None, "코메토, 도담 중에 누가 해?")
            .await,
        Some(w.helper),
    )
    .await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_product_is_chosen_before_checking_availability() {
    let w = setup(false).await;
    let mine = muse(&w, w.me.id).await;
    let other = muse(&w, w.mate.id).await;
    w.sql(&format!(
        "INSERT INTO agent_profile (workspace_id,agent_member_id,updated_by,paused)
         VALUES ('{}','{mine}','{}',true)
         ON CONFLICT (agent_member_id) DO UPDATE SET paused=true",
        w.workspace, w.me.id
    ))
    .await;
    let room = w.channel;
    check(&w, w.say(&w.me, room, None, "뮤즈야").await, None).await;
    w.turn(room, Some(mine)).await;
    check(&w, w.say(&w.mate, room, None, "뮤즈야").await, None).await;
    w.turn(room, Some(other)).await;
    check(&w, w.say(&w.me, room, None, "뮤즈야").await, Some(other)).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn shared_display_names_use_the_same_order_as_products() {
    let w = setup(false).await;
    let mine = seed_agent(&w.su, w.workspace, "도담", w.me.id).await;
    let other = seed_agent(&w.su, w.workspace, "도담", w.mate.id).await;
    let room = seed_channel(&w.su, w.workspace, &[w.me.id, w.mate.id, mine, other]).await;
    check(&w, w.say(&w.me, room, None, "도담아").await, Some(mine)).await;
    w.turn(room, Some(other)).await;
    check(&w, w.say(&w.me, room, None, "도담아").await, Some(other)).await;
}

// Fresh threads keep a previous waiting turn from folding the next reply into it.
// Compare the same members, including the human's inbox and unread badge. Only the
// per-send identifiers in the audit detail differ between the two rooms.
async fn reply_outcome(w: &World, body: &str) -> Value {
    let room = seed_channel(&w.su, w.workspace, &[w.me.id, w.mate.id, w.helper]).await;
    let root = w.written(w.helper, room, None, "진행할까요?").await;
    let id = w.say(&w.me, room, Some(root), body).await;
    sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'runs', (SELECT jsonb_agg(jsonb_build_array(agent_member_id,status,input->'addressing',called_via) ORDER BY agent_member_id)
                     FROM agent_run WHERE trigger_message_id=m.id),
            'badge', (SELECT mention_count FROM read_state WHERE channel_id=m.channel_id AND member_id=$2),
            'inbox', (SELECT jsonb_agg(jsonb_build_array(kind,reasons) ORDER BY kind) FROM inbox_item
                      WHERE message_id=m.id AND member_id=$2),
            'mentions', m.props->'mention_member_ids',
            'audits', (SELECT jsonb_agg(jsonb_build_array(action,actor_member_id,subject_member_id,target_type,
                       detail - ARRAY['channel_id','message_id','run_id','idempotency_key']) ORDER BY action,subject_member_id)
                       FROM audit_log WHERE target_id=m.id),
            'listen', EXISTS(SELECT FROM dm_listen_due WHERE last_message_id=m.id)
         ) FROM message m WHERE id=$1"
    ).bind(id).bind(w.mate.id).fetch_one(&w.su).await.unwrap()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn non_calls_have_identical_results_with_the_switch_on_and_off() {
    let mut w = setup(true).await;
    let mut results = Vec::new();
    let mut saw_badge = false;
    let mut saw_thread = false;
    for body in [
        "그대로 해 줘",
        "@민수 확인해 줘",
        "@oort-helper 확인해 줘",
        "@민수 @oort-helper",
        "코메토야, @민수",
        "코메토야, @unknown",
        "코메토야, mail@example.org",
        "메일은 mail@example.org",
        "코메토야 @",
        "문자 @ 하나",
        "(@민수)",
        "(@oort-helper)",
        "[괄호] @민수",
        "[메모](https://example.org) @민수",
        "[@민수](https://example.org)",
        "https://example.org/@민수",
        "www.example.org/@oort-helper",
        "> @민수",
        "> @oort-helper\n그대로",
        "“@민수”",
        "‘@oort-helper’",
        "「@민수」",
        "『@oort-helper』",
        "« @민수 »",
        "\"@민수\"",
        "\"확인 @민수",
        "“확인 @oort-helper",
        "`확인 @민수",
        "`@민수`",
        "`@oort-helper`",
        "```\n@민수\n```",
        "```\n@oort-helper",
        "~~~\n@민수\n~~~",
        "코메토야, `@민수`",
        "코메토야, `@unknown`",
        "Fwd: @민수",
        "-----Original Message-----\n@oort-helper",
        "전달한 메시지\n@민수",
        "---------- Forwarded message ---------\n@민수",
        "전달된 메시지\n@oort-helper",
        "“코메토야, 봐 줘”",
        "코메토가 썼어",
        "코메토, 민수 중에 누가 해?",
    ] {
        results.push((body, reply_outcome(&w, body).await));
    }
    w.base = start_api(momo_app_pool_with_max(4).await, |s| s.with_dm_listen(true)).await;
    let mut differences = Vec::new();
    for (body, enabled) in results {
        let disabled = reply_outcome(&w, body).await;
        saw_badge |= disabled["badge"] == 1;
        saw_thread |= disabled["runs"][0][2] == "thread_reply";
        if enabled != disabled {
            differences.push((body, enabled, disabled));
        }
    }
    assert!(differences.is_empty(), "{differences:#?}");
    assert!(saw_badge && saw_thread);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn overlapping_forms_of_address_stay_quiet_in_a_thread() {
    let w = setup(false).await;
    let longer = seed_agent(&w.su, w.workspace, "코메토야", w.me.id).await;
    let room = seed_channel(&w.su, w.workspace, &[w.me.id, w.helper, longer]).await;
    let root = w.written(w.helper, room, None, "확인할까요?").await;
    for body in ["코메토야, 확인해 줘", "코메토, 확인해 줘"] {
        check(&w, w.say(&w.me, room, Some(root), body).await, None).await;
    }
    let person = seed_member(&w.su, w.workspace, "human", "코메토야", "member").await;
    let room = seed_channel(&w.su, w.workspace, &[w.me.id, w.helper, person]).await;
    let root = w.written(w.helper, room, None, "확인할까요?").await;
    for body in ["코메토야, 확인해 줘", "코메토, 확인해 줘"] {
        check(&w, w.say(&w.me, room, Some(root), body).await, None).await;
    }
}
