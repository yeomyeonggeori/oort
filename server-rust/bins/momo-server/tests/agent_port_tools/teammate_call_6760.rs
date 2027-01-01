//! #6760 — ADR-0162 증보 13 PX5 · PX6 (ADR-0193 D19 증보 T4): a teammate's job on a member's
//! own external connection is held to the called channel ∩ what the caller reads now (PX-T9),
//! to the seven tools (PX-T10) and to one reply place (PX-T11), and every teammate call and
//! every refusal leaves its audit row with no body (PX-T12). Each negative has its positive
//! control beside it, and the owner's own job is the contrast for the guards.
use super::*;

struct Px {
    fixture: Fixture,
    connection: Uuid,
    workspace: Uuid,
    owner_jwt: String,
    teammate: Uuid,
    teammate_jwt: String,
    agent: Uuid,
    handle_name: String,
    bearer: String,
    channel_a: Uuid,
    channel_b: Uuid,
}

async fn set_registration_6984(su: &PgPool, workspace: Uuid, enabled: bool) {
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', to_jsonb($2::boolean)) WHERE id = $1",
    )
    .bind(workspace)
    .bind(enabled)
    .execute(su)
    .await
    .expect("set personal registration");
}

/// A member's own external connection seated in two channels: A is 「팀원도」, B is left at
/// 「주인만」 (no row). The teammate is a non-guest member of A only.
async fn seed_px_6760(su: &PgPool) -> Px {
    let fixture = seed(su).await;
    set_registration_6984(su, fixture.workspace, true).await;
    let owner = fixture.human;
    let (channel_a, channel_b) = (fixture.channel, fixture.private_channel);
    let agent = Uuid::new_v4();
    let handle_name = format!("mine-{}", agent.simple());
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent','Mine',$3)",
    )
    .bind(agent)
    .bind(fixture.workspace)
    .bind(&handle_name)
    .execute(su)
    .await
    .expect("seed personal agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           classification, classification_status, classification_source, \
                           classified_at, personal_external_owner_id) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                'personal','classified','self_registration',now(),$3)",
    )
    .bind(agent)
    .bind(fixture.workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed personal external agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(fixture.workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(agent)
    .bind(fixture.workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent profile");
    for channel in [channel_a, channel_b] {
        add_member_2915(su, fixture.workspace, channel, agent).await;
    }
    let connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5, \
           ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                 'agent:jobs:read','agent:runs:callback','workspace:propose']::text[],$4)",
    )
    .bind(connection)
    .bind(fixture.workspace)
    .bind(agent)
    .bind(owner)
    .bind(vec![channel_a, channel_b])
    .execute(su)
    .await
    .expect("seed personal connection");
    let bearer = raw_credential(fixture.workspace);
    let token = insert_hosted_token(
        su,
        fixture.workspace,
        agent,
        connection,
        &bearer,
        &[
            "agent:port:connect",
            "agent:inbox:read",
            "messages:read",
            "messages:write",
            "agent:jobs:read",
            "agent:runs:callback",
            "workspace:propose",
        ],
        owner,
    )
    .await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate personal connection");
    sqlx::query(
        "INSERT INTO hosted_channel_call_policy \
           (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
         VALUES ($1,$2,$3,'teammates',$4)",
    )
    .bind(fixture.workspace)
    .bind(agent)
    .bind(channel_a)
    .bind(owner)
    .execute(su)
    .await
    .expect("open channel A to teammates");
    let (teammate, teammate_jwt) = seed_human_2915(su, &fixture, "member", "Teammate").await;
    add_member_2915(su, fixture.workspace, channel_a, teammate).await;
    Px {
        connection,
        workspace: fixture.workspace,
        owner_jwt: fixture.human_jwt.clone(),
        teammate,
        teammate_jwt,
        agent,
        handle_name,
        bearer,
        channel_a,
        channel_b,
        fixture,
    }
}

async fn audit_count_6760(
    su: &PgPool,
    workspace: Uuid,
    action: &str,
    key: &str,
    value: &str,
) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id=$1 AND action=$2 AND detail->>$3 = $4",
    )
    .bind(workspace)
    .bind(action)
    .bind(key)
    .bind(value)
    .fetch_one(su)
    .await
    .expect("audit count")
}

/// Mention verdict rows (`agent.mention.skipped`) the mention pass left for one message.
async fn mention_verdicts_6760(su: &PgPool, workspace: Uuid, message: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id=$1 AND action='agent.mention.skipped' \
            AND target_type='message' AND target_id=$2",
    )
    .bind(workspace)
    .bind(message)
    .fetch_one(su)
    .await
    .expect("mention verdict count")
}

async fn audit_bodies_6760(su: &PgPool, workspace: Uuid) -> String {
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id=$1 AND action LIKE 'agent.teammate_call%'",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("teammate-call audit rows");
    Value::Array(rows).to_string()
}

const SECRET_B: &str = "B-ONLY-6760-owner-note";
const ASK_A: &str = "A-6760-teammate-request";

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t9_t10_t11_t12_a_teammate_job_is_held_to_its_channel_its_seven_tools_and_its_thread() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    // The owner's note in the 「주인만」 channel B, then a teammate's call in A.
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        px.channel_b,
        SECRET_B,
    )
    .await;
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        &format!("@{} {ASK_A}", px.handle_name),
    )
    .await;
    // PX-T12: the call that made a job left exactly one row, with no body.
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call",
            "outcome",
            "job_created"
        )
        .await,
        1
    );

    let (status, started) = call(&client, &base, &px.bearer, "oort_job_start", json!({})).await;
    assert_eq!(status, 200, "{started}");
    let job = &structured(&started)["job"];
    assert_eq!(job["work"]["invokerRelation"], "teammate", "{started}");
    assert_eq!(
        job["work"]["authorMemberId"]
            .as_str()
            .map(str::to_lowercase),
        Some(px.teammate.to_string())
    );
    let handle = job["leaseHandle"]
        .as_str()
        .expect("lease handle")
        .to_string();
    let trigger = job["work"]["triggerMessageId"]
        .as_str()
        .expect("trigger id")
        .to_string();
    // PX-T9: the job and its start conversation carry nothing of B.
    assert!(!started.to_string().contains(SECRET_B), "{started}");
    assert!(
        started.to_string().contains(ASK_A),
        "positive control: A's request is there"
    );

    // ---- PX-T9 (negative): the same handle reading B is the missing-channel answer + 1 row.
    let reads_before = audit_count_6760(
        &su,
        px.workspace,
        "agent.teammate_call.refused",
        "guard",
        "read",
    )
    .await;
    let (_, read_b) = call(
        &client,
        &base,
        &px.bearer,
        "oort_conversation_read",
        json!({"channelId": px.channel_b, "leaseHandle": handle}),
    )
    .await;
    assert_eq!(error_code(&read_b), -32004, "{read_b}");
    assert!(!read_b.to_string().contains(SECRET_B));
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call.refused",
            "guard",
            "read"
        )
        .await,
        reads_before + 1
    );
    // (positive control) the same handle reading A succeeds.
    let (status, read_a) = call(
        &client,
        &base,
        &px.bearer,
        "oort_conversation_read",
        json!({"channelId": px.channel_a, "leaseHandle": handle}),
    )
    .await;
    assert_eq!(status, 200, "{read_a}");
    assert!(read_a.to_string().contains(ASK_A));
    // (contrast) without a handle the connection reads B, as the owner's range (PX5 ④).
    let (status, read_b_bare) = call(
        &client,
        &base,
        &px.bearer,
        "oort_conversation_read",
        json!({"channelId": px.channel_b}),
    )
    .await;
    assert_eq!(status, 200, "{read_b_bare}");

    // ---- PX-T10: a tool outside the seven, with the teammate's handle: refused, nothing run.
    let tools_before = audit_count_6760(
        &su,
        px.workspace,
        "agent.teammate_call.refused",
        "guard",
        "tool",
    )
    .await;
    let approvals_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id=$1")
            .bind(px.workspace)
            .fetch_one(&su)
            .await
            .expect("approval count");
    let (_, proposed) = call(
        &client,
        &base,
        &px.bearer,
        "oort_action_propose",
        json!({"handle": handle, "actionId": "invite.create", "args": {"role": "member"}}),
    )
    .await;
    assert_eq!(error_code(&proposed), -32003, "{proposed}");
    let approvals_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id=$1")
            .bind(px.workspace)
            .fetch_one(&su)
            .await
            .expect("approval count");
    assert_eq!(approvals_after, approvals_before, "execution 0");
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call.refused",
            "guard",
            "tool"
        )
        .await,
        tools_before + 1
    );

    // ---- PX-T11: the teammate's handle posts in the called thread only.
    let places_before = audit_count_6760(
        &su,
        px.workspace,
        "agent.teammate_call.refused",
        "guard",
        "place",
    )
    .await;
    let (_, elsewhere) = call(
        &client,
        &base,
        &px.bearer,
        "oort_message_post",
        json!({"channelId": px.channel_b, "clientMsgId": Uuid::new_v4(),
               "body": "답", "leaseHandle": handle}),
    )
    .await;
    assert_eq!(error_code(&elsewhere), -32003, "{elsewhere}");
    let (_, main_flow) = call(
        &client,
        &base,
        &px.bearer,
        "oort_message_post",
        json!({"channelId": px.channel_a, "clientMsgId": Uuid::new_v4(),
               "body": "답", "leaseHandle": handle}),
    )
    .await;
    assert_eq!(error_code(&main_flow), -32003, "{main_flow}");
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call.refused",
            "guard",
            "place"
        )
        .await,
        places_before + 2,
        "another channel and the main flow of the called channel: each refused, each one row"
    );
    let (status, in_thread) = call(
        &client,
        &base,
        &px.bearer,
        "oort_message_post",
        json!({"channelId": px.channel_a, "clientMsgId": Uuid::new_v4(),
               "body": format!("답 @{}", px.handle_name), "rootId": trigger, "leaseHandle": handle}),
    )
    .await;
    assert_eq!(status, 200, "{in_thread}");
    // A mention inside the teammate's work is not routed at all: the post leaves no mention
    // verdict (an agent's own post with a mention normally leaves a skip row — see the owner's
    // contrast in `px_t10_…`).
    let posted = Uuid::parse_str(
        structured(&in_thread)["messageId"]
            .as_str()
            .expect("posted message id"),
    )
    .expect("uuid");
    assert_eq!(mention_verdicts_6760(&su, px.workspace, posted).await, 0);

    // PX-T12: no request text, argument or answer in any teammate-call row.
    let bodies = audit_bodies_6760(&su, px.workspace).await;
    for text in [ASK_A, SECRET_B, "invite.create", "답"] {
        assert!(!bodies.contains(text), "{text} leaked into {bodies}");
    }
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t10_the_owners_own_job_keeps_every_tool_and_a_value_of_owner_only_closes_teammates() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    // (contrast) The owner's own call: the guard is not in the way.
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        px.channel_b,
        &format!("@{} 주인의 일", px.handle_name),
    )
    .await;
    // Claimed (the door a proposal's lease comes from), not merely started.
    let (status, claimed) = call(
        &client,
        &base,
        &px.bearer,
        "oort_jobs_claim",
        json!({"limit": 10}),
    )
    .await;
    assert_eq!(status, 200, "{claimed}");
    assert_eq!(
        structured(&claimed)["jobs"][0]["work"]["invokerRelation"],
        "owner",
        "{claimed}"
    );
    let handle = structured(&claimed)["jobs"][0]["leaseHandle"]
        .as_str()
        .expect("owner handle")
        .to_string();
    // (contrast for PX-T11's mention line) the owner's job posting a mention: the mention pass
    // runs and leaves its verdict row for that post.
    let (status, owner_post) = call(
        &client,
        &base,
        &px.bearer,
        "oort_message_post",
        json!({"channelId": px.channel_b, "clientMsgId": Uuid::new_v4(),
               "body": format!("답 @{}", px.handle_name), "leaseHandle": handle}),
    )
    .await;
    assert_eq!(status, 200, "{owner_post}");
    let owner_posted = Uuid::parse_str(
        structured(&owner_post)["messageId"]
            .as_str()
            .expect("posted message id"),
    )
    .expect("uuid");
    assert_eq!(
        mention_verdicts_6760(&su, px.workspace, owner_posted).await,
        1
    );

    let (status, proposed) = call(
        &client,
        &base,
        &px.bearer,
        "oort_action_propose",
        json!({"handle": handle, "actionId": "invite.create", "args": {"role": "member"}}),
    )
    .await;
    // The owner's job keeps the propose door: the same call that the teammate's handle is
    // refused for raises exactly one card here.
    assert_eq!(status, 200, "{proposed}");
    assert!(
        structured(&proposed)["approvalId"].is_string(),
        "{proposed}"
    );
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call.refused",
            "guard",
            "tool"
        )
        .await,
        0
    );
    // T-T1 / T-T5: channel B (no row = 「주인만」) — a teammate's call there makes no job.
    add_member_2915(&su, px.workspace, px.channel_b, px.teammate).await;
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_b,
        &format!("@{} 해 줘", px.handle_name),
    )
    .await;
    let jobs_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job' \
           AND partition_key=$2 AND lower(payload->>'author_member_id')=lower($3::text)",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .bind(px.teammate.to_string())
    .fetch_one(&su)
    .await
    .expect("teammate jobs");
    assert_eq!(jobs_b, 0);
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call",
            "outcome",
            "closed"
        )
        .await,
        1
    );
}

async fn post_json_6760(
    client: &reqwest::Client,
    base: &str,
    jwt: &str,
    path: &str,
    body: Value,
) -> (u16, Value) {
    let response = client
        .post(format!("{base}{path}"))
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("request");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn approved_channels_6760(su: &PgPool, px: &Px) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(px.workspace)
    .bind(px.connection)
    .fetch_one(su)
    .await
    .expect("approved channels")
}

async fn agent_jobs_6760(su: &PgPool, px: &Px) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job' AND partition_key=$2",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(su)
    .await
    .expect("job count")
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_6984_pauses_personal_calls_and_keeps_team_calls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app.clone(), true).await;
    let client = reqwest::Client::new();
    let (ws, channel, team) = (px.workspace, px.channel_a, px.fixture.hosted_agent);

    for enabled in [false, true] {
        set_registration_6984(&su, ws, enabled).await;
        let entries = momo_db::with_tenant_tx(&app, ws, move |conn| {
            Box::pin(momo_agent::teammate_call::channel_call_values_in_tx(
                conn, ws, channel,
            ))
        })
        .await
        .expect("read the existing seat");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].agent_member_id, px.agent);
        assert_eq!(entries[0].value.as_wire(), "teammates");
        assert_eq!(entries[0].registration_enabled, enabled);

        for jwt in [&px.teammate_jwt, &px.owner_jwt] {
            say_2915(
                &client,
                &base,
                jwt,
                ws,
                channel,
                &format!("@{} personal", px.handle_name),
            )
            .await;
        }
        assert_eq!(agent_jobs_6760(&su, &px).await, if enabled { 2 } else { 0 });
        if !enabled {
            say_2915(
                &client,
                &base,
                &px.teammate_jwt,
                ws,
                channel,
                &format!("@hosted-{} team", team.simple()),
            )
            .await;
            assert_eq!(dm_jobs_2915(&su, ws, team, channel).await, 1);
        }
    }
}

/// PX-T2 (R91 · R92) at the routes: the owner's request changes no approval and makes no job;
/// an admin outside the channel sees nothing, a non-admin member is refused, the owner (a
/// workspace owner here) cannot approve their own seat; another admin in the channel seats
/// exactly that channel.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t2_a_seat_request_is_a_request_and_only_another_admin_in_the_channel_seats_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server_with_access_layer(app, true, true).await;
    let client = reqwest::Client::new();

    let channel_c = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) \
         VALUES($1,$2,'public',$3,true)",
    )
    .bind(channel_c)
    .bind(px.workspace)
    .bind(format!("seat-{}", channel_c.simple()))
    .execute(&su)
    .await
    .expect("seed channel C");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(channel_c)
        .bind(px.workspace)
        .execute(&su)
        .await
        .expect("seed channel C seq");
    let (admin_in, admin_in_jwt) = seed_human_2915(&su, &px.fixture, "admin", "Admin In").await;
    let (_admin_out, admin_out_jwt) = seed_human_2915(&su, &px.fixture, "admin", "Admin Out").await;
    let (member_in, member_in_jwt) = seed_human_2915(&su, &px.fixture, "member", "Member In").await;
    for member in [px.fixture.human, admin_in, member_in] {
        add_member_2915(&su, px.workspace, channel_c, member).await;
    }
    let before = approved_channels_6760(&su, &px).await;
    let jobs_before = agent_jobs_6760(&su, &px).await;

    // The owner requests: a pending row, nothing approved, no job.
    let (status, requested) = post_json_6760(
        &client,
        &base,
        &px.owner_jwt,
        &format!(
            "/v1/workspaces/{}/hosted-agent-connections/{}/seat-requests",
            px.workspace, px.connection
        ),
        json!({"channelId": channel_c}),
    )
    .await;
    assert_eq!(status, 201, "{requested}");
    let request_id = requested["seatRequestId"].as_str().expect("id").to_string();
    assert_eq!(approved_channels_6760(&su, &px).await, before);
    assert_eq!(agent_jobs_6760(&su, &px).await, jobs_before);
    // A member who is not the owner cannot request.
    let (status, _) = post_json_6760(
        &client,
        &base,
        &member_in_jwt,
        &format!(
            "/v1/workspaces/{}/hosted-agent-connections/{}/seat-requests",
            px.workspace, px.connection
        ),
        json!({"channelId": channel_c}),
    )
    .await;
    assert_eq!(status, 404);

    let decide = format!(
        "/v1/workspaces/{}/hosted-seat-requests/{request_id}/decision",
        px.workspace
    );
    let (status, _) = post_json_6760(
        &client,
        &base,
        &admin_out_jwt,
        &decide,
        json!({"approve": true}),
    )
    .await;
    assert_eq!(status, 404, "an admin outside the channel sees no request");
    let (status, _) = post_json_6760(
        &client,
        &base,
        &member_in_jwt,
        &decide,
        json!({"approve": true}),
    )
    .await;
    assert_eq!(status, 403, "a channel member who is not a workspace admin");
    let (status, self_approval) = post_json_6760(
        &client,
        &base,
        &px.owner_jwt,
        &decide,
        json!({"approve": true}),
    )
    .await;
    assert_eq!(status, 403, "{self_approval}");
    assert_eq!(
        self_approval["error"]["code"], "seat_request_self_approval",
        "{self_approval}"
    );
    assert_eq!(
        approved_channels_6760(&su, &px).await,
        before,
        "no refusal seats anything"
    );

    // (positive control) another workspace admin in the channel seats exactly C.
    let (status, approved) = post_json_6760(
        &client,
        &base,
        &admin_in_jwt,
        &decide,
        json!({"approve": true}),
    )
    .await;
    assert_eq!(status, 200, "{approved}");
    let mut after = approved_channels_6760(&su, &px).await;
    after.retain(|channel| !before.contains(channel));
    assert_eq!(after, vec![channel_c]);
    assert_eq!(agent_jobs_6760(&su, &px).await, jobs_before);
}

/// T-T2 · T-T3 (R90): 「확인 뒤 전달」 makes no job before the owner forwards; only the owner
/// decides; a forward makes exactly one job carrying the forwarding owner, and the same decision
/// again makes none; a passed deadline, a stale value and a value turned back to 「주인만」 make
/// none.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn t_t2_t_t3_a_confirm_first_call_becomes_one_job_only_when_the_owner_forwards_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    let set_value = |value: &'static str| {
        let client = client.clone();
        let base = base.clone();
        let jwt = px.owner_jwt.clone();
        let path = format!(
            "/v1/workspaces/{}/hosted-agent-connections/{}/channels/{}/teammate-call",
            px.workspace, px.connection, px.channel_a
        );
        async move {
            let response = client
                .put(format!("{base}{path}"))
                .bearer_auth(jwt)
                .json(&json!({"value": value}))
                .send()
                .await
                .expect("put value");
            response.status().as_u16()
        }
    };
    assert_eq!(set_value("confirm_first").await, 200);
    let ask = |n: u32| {
        let client = client.clone();
        let base = base.clone();
        let jwt = px.teammate_jwt.clone();
        let (workspace, channel) = (px.workspace, px.channel_a);
        let body = format!("@{} 부탁 {n}", px.handle_name);
        async move { say_2915(&client, &base, &jwt, workspace, channel, &body).await }
    };
    let pending_ids = |su: PgPool, workspace: Uuid| async move {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM hosted_teammate_forward WHERE workspace_id=$1 AND status='pending' \
              ORDER BY created_at",
        )
        .bind(workspace)
        .fetch_all(&su)
        .await
        .expect("pending forwards");
        ids
    };
    let decide = |id: Uuid, jwt: String, forward: bool| {
        let client = client.clone();
        let base = base.clone();
        let path = format!(
            "/v1/workspaces/{}/teammate-forwards/{id}/decision",
            px.workspace
        );
        async move { post_json_6760(&client, &base, &jwt, &path, json!({"forward": forward})).await }
    };

    // Before the owner forwards: no job, one pending request.
    ask(1).await;
    assert_eq!(agent_jobs_6760(&su, &px).await, 0);
    let first = pending_ids(su.clone(), px.workspace).await;
    assert_eq!(first.len(), 1);
    // Only the owner decides.
    let (status, _) = decide(first[0], px.teammate_jwt.clone(), true).await;
    assert_eq!(status, 404);
    assert_eq!(agent_jobs_6760(&su, &px).await, 0);
    // Forward: exactly one job, carrying the forwarding owner; the same decision again: still one.
    let (status, forwarded) = decide(first[0], px.owner_jwt.clone(), true).await;
    assert_eq!(status, 200, "{forwarded}");
    assert_eq!(forwarded["status"], "forwarded", "{forwarded}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
    let stamped: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox WHERE workspace_id=$1 AND kind='agent_job' AND partition_key=$2",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(&su)
    .await
    .expect("forwarded job");
    assert_eq!(stamped["invoker_relation"], "teammate");
    assert_eq!(stamped["forwarded_by_owner"], true);
    let (status, again) = decide(first[0], px.owner_jwt.clone(), true).await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);

    // A passed deadline: zero.
    ask(2).await;
    let second = pending_ids(su.clone(), px.workspace).await;
    assert_eq!(second.len(), 1);
    sqlx::query(
        "UPDATE hosted_teammate_forward SET expires_at = now() - interval '1 minute' \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(px.workspace)
    .bind(second[0])
    .execute(&su)
    .await
    .expect("expire");
    let (_, expired) = decide(second[0], px.owner_jwt.clone(), true).await;
    assert_eq!(expired["status"], "expired", "{expired}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);

    // The value changed behind the request (re-check at forward time): zero.
    ask(3).await;
    let third = pending_ids(su.clone(), px.workspace).await;
    sqlx::query(
        "UPDATE hosted_channel_call_policy SET value='owner_only' \
          WHERE workspace_id=$1 AND agent_member_id=$2 AND channel_id=$3",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .bind(px.channel_a)
    .execute(&su)
    .await
    .expect("value behind the request");
    let (_, stale) = decide(third[0], px.owner_jwt.clone(), true).await;
    assert_eq!(stale["status"], "cancelled", "{stale}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);

    // T-T3: turned back to 「주인만」 through the route, the waiting request is closed: zero.
    assert_eq!(set_value("confirm_first").await, 200);
    ask(4).await;
    let fourth = pending_ids(su.clone(), px.workspace).await;
    assert_eq!(fourth.len(), 1);
    assert_eq!(set_value("owner_only").await, 200);
    assert!(pending_ids(su.clone(), px.workspace).await.is_empty());
    let (_, closed) = decide(fourth[0], px.owner_jwt.clone(), true).await;
    assert_ne!(closed["status"], "forwarded", "{closed}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
}

/// A tools/call whose refusal may carry no JSON body (the dead-credential answer).
async fn call_text_6760(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    tool: &str,
    arguments: Value,
) -> (u16, String) {
    let body = modern_body(
        "tools/call",
        json!(Uuid::new_v4().to_string()),
        json!({"name": tool, "arguments": arguments}),
    );
    let response = client
        .post(format!("{base}{PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool)
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("tools/call responds");
    let status = response.status().as_u16();
    (status, response.text().await.unwrap_or_default())
}

async fn seed_public_channel_6760(su: &PgPool, workspace: Uuid, tag: &str) -> (Uuid, String) {
    let channel = Uuid::new_v4();
    let name = format!("{tag}-{}", &channel.simple().to_string()[..12]);
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) \
         VALUES($1,$2,'public',$3,true)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(&name)
    .execute(su)
    .await
    .expect("seed public channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel seq");
    (channel, name)
}

async fn set_personal_owner_6760(su: &PgPool, px: &Px, owner: Option<Uuid>) {
    sqlx::query(
        "UPDATE agent SET personal_external_owner_id=$3 WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .bind(owner)
    .execute(su)
    .await
    .expect("set the personal owner column");
}

async fn approval_count_6760(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id=$1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("approval count")
}

/// PX2 (ADR-0162 증보 13): a member's own external connection is seated only through its owner's
/// seat request and another approver — the `hosted.channels.grant` card is not a door for it,
/// neither on the proposal nor at the decision of a card raised while the agent still counted as
/// a team connection, even when the deciding person is its owner and a workspace admin. The same
/// card keeps working for a team connection, and the seat request seats the personal one.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px2_a_personal_connection_is_seated_only_through_a_seat_request_never_the_grant_card() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server_with_access_layer(app, true, true).await;
    let client = reqwest::Client::new();
    let (channel_c, name_c) = seed_public_channel_6760(&su, px.workspace, "grant-c").await;
    let (channel_d, name_d) = seed_public_channel_6760(&su, px.workspace, "grant-d").await;
    let (admin_in, admin_in_jwt) = seed_human_2915(&su, &px.fixture, "admin", "Admin In").await;
    for member in [px.fixture.human, admin_in] {
        add_member_2915(&su, px.workspace, channel_c, member).await;
    }

    // Each proposal under a fresh job of the owner's own (one card holds its run).
    let propose = |action: &'static str, args: Value| {
        let client = client.clone();
        let base = base.clone();
        let bearer = px.bearer.clone();
        let (owner_jwt, workspace, channel_b) = (px.owner_jwt.clone(), px.workspace, px.channel_b);
        let handle_name = px.handle_name.clone();
        async move {
            say_2915(
                &client,
                &base,
                &owner_jwt,
                workspace,
                channel_b,
                &format!("@{handle_name} 채널 부탁"),
            )
            .await;
            let (status, claimed) = call(
                &client,
                &base,
                &bearer,
                "oort_jobs_claim",
                json!({"limit": 10}),
            )
            .await;
            assert_eq!(status, 200, "{claimed}");
            let handle = structured(&claimed)["jobs"][0]["leaseHandle"]
                .as_str()
                .expect("owner handle")
                .to_string();
            call(
                &client,
                &base,
                &bearer,
                "oort_action_propose",
                json!({"handle": handle, "actionId": action, "args": args}),
            )
            .await
        }
    };
    let before = approved_channels_6760(&su, &px).await;

    // (negative) on the proposal: no card, nothing approved.
    let approvals_before = approval_count_6760(&su, px.workspace).await;
    let (_, refused) = propose("hosted.channels.grant", json!({"channels": [name_c]})).await;
    assert!(structured(&refused)["approvalId"].is_null(), "{refused}");
    assert_eq!(
        approval_count_6760(&su, px.workspace).await,
        approvals_before
    );

    // Two cards raised while the agent counted as a team connection.
    set_personal_owner_6760(&su, &px, None).await;
    let (status, card_c) = propose("hosted.channels.grant", json!({"channels": [name_c]})).await;
    assert_eq!(status, 200, "{card_c}");
    let card_c = proposed_approval_3706(&card_c);
    let (status, card_d) = propose("hosted.channels.grant", json!({"channels": [name_d]})).await;
    assert_eq!(status, 200, "{card_d}");
    let card_d = proposed_approval_3706(&card_d);
    // (positive control) a team connection's card still seats its channel.
    let (status, _h, approved_d) = decide_as(
        &client,
        &base,
        px.workspace,
        &px.owner_jwt,
        card_d,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(status, 200, "{approved_d}");
    assert!(approved_channels_6760(&su, &px).await.contains(&channel_d));

    // (negative) back to a member's own connection: its owner — a workspace admin — deciding
    // the stored card seats nothing.
    set_personal_owner_6760(&su, &px, Some(px.fixture.human)).await;
    let (status, _h, self_approved) = decide_as(
        &client,
        &base,
        px.workspace,
        &px.owner_jwt,
        card_c,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_ne!(status, 200, "{self_approved}");
    let after = approved_channels_6760(&su, &px).await;
    assert!(!after.contains(&channel_c), "{after:?}");
    assert_eq!(
        membership_role_3707(&su, channel_c, px.agent).await,
        None,
        "not seated either"
    );

    // (positive) the seat request: the owner asks, another admin in the channel seats C.
    let (status, requested) = post_json_6760(
        &client,
        &base,
        &px.owner_jwt,
        &format!(
            "/v1/workspaces/{}/hosted-agent-connections/{}/seat-requests",
            px.workspace, px.connection
        ),
        json!({"channelId": channel_c}),
    )
    .await;
    assert_eq!(status, 201, "{requested}");
    let request_id = requested["seatRequestId"].as_str().expect("id").to_string();
    let (status, seated) = post_json_6760(
        &client,
        &base,
        &admin_in_jwt,
        &format!(
            "/v1/workspaces/{}/hosted-seat-requests/{request_id}/decision",
            px.workspace
        ),
        json!({"approve": true}),
    )
    .await;
    assert_eq!(status, 200, "{seated}");
    let mut added = approved_channels_6760(&su, &px).await;
    added.retain(|channel| !before.contains(channel));
    added.sort();
    let mut expected = vec![channel_c, channel_d];
    expected.sort();
    assert_eq!(added, expected);

    // The same door through a new room: a room that would seat the personal agent is no card;
    // (positive control) the same room without the agent seated is one.
    let approvals_before = approval_count_6760(&su, px.workspace).await;
    let room = format!("room-{}", &Uuid::new_v4().simple().to_string()[..10]);
    let (_, refused) = propose(
        "channel.create",
        json!({"name": room, "kind": "public", "addProposer": true}),
    )
    .await;
    assert!(structured(&refused)["approvalId"].is_null(), "{refused}");
    assert_eq!(
        approval_count_6760(&su, px.workspace).await,
        approvals_before
    );
    let (status, unseated) = propose(
        "channel.create",
        json!({"name": room, "kind": "public", "addProposer": false}),
    )
    .await;
    assert_eq!(status, 200, "{unseated}");
    assert!(
        structured(&unseated)["approvalId"].is_string(),
        "{unseated}"
    );
}

/// T3: what the owner confirmed is what leaves. A 「확인 뒤 전달」 call
/// edited after the request is not forwarded — zero jobs, the request closed, one audit row with
/// the reason `body_changed`; an unedited call forwards as before.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn t_t3_a_call_edited_after_its_request_is_closed_not_forwarded() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let response = client
        .put(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}/channels/{}/teammate-call",
            px.workspace, px.connection, px.channel_a
        ))
        .bearer_auth(&px.owner_jwt)
        .json(&json!({"value": "confirm_first"}))
        .send()
        .await
        .expect("put value");
    assert_eq!(response.status().as_u16(), 200);
    let pending = |su: PgPool, workspace: Uuid| async move {
        let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT id, message_id FROM hosted_teammate_forward \
              WHERE workspace_id=$1 AND status='pending' ORDER BY created_at",
        )
        .bind(workspace)
        .fetch_all(&su)
        .await
        .expect("pending forwards");
        rows
    };
    let decide = |id: Uuid| {
        let client = client.clone();
        let base = base.clone();
        let jwt = px.owner_jwt.clone();
        let path = format!(
            "/v1/workspaces/{}/teammate-forwards/{id}/decision",
            px.workspace
        );
        async move { post_json_6760(&client, &base, &jwt, &path, json!({"forward": true})).await }
    };

    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        &format!("@{} 원래 부탁", px.handle_name),
    )
    .await;
    let first = pending(su.clone(), px.workspace).await;
    assert_eq!(first.len(), 1);
    // The teammate edits the called message after the request.
    let edited = client
        .patch(format!(
            "{base}/v1/workspaces/{}/messages/{}",
            px.workspace, first[0].1
        ))
        .bearer_auth(&px.teammate_jwt)
        .json(&json!({"body": format!("@{} 바뀐 부탁", px.handle_name)}))
        .send()
        .await
        .expect("edit");
    assert!(edited.status().is_success(), "{}", edited.status());
    let (status, closed) = decide(first[0].0).await;
    assert_eq!(status, 200, "{closed}");
    assert_eq!(closed["status"], "cancelled", "{closed}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 0);
    assert_eq!(
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call",
            "outcome",
            "body_changed"
        )
        .await,
        1
    );

    // (positive control) an unedited call forwards: exactly one job.
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        &format!("@{} 다른 부탁", px.handle_name),
    )
    .await;
    let second = pending(su.clone(), px.workspace).await;
    assert_eq!(second.len(), 1);
    let (status, forwarded) = decide(second[0].0).await;
    assert_eq!(status, 200, "{forwarded}");
    assert_eq!(forwarded["status"], "forwarded", "{forwarded}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
}

/// PX1: a member's own external connection answers only while its owner
/// is an active non-guest person of the workspace. Made a guest or suspended, the owner's
/// connection gets the dead-credential answer for every call (a read, a claim) and nothing is
/// read; back to a member, it answers again. The flips here are direct row writes, so this
/// measures the per-request judgment alone; the membership routes also retire the connection in
/// the same transaction (the `px_t8_…` tests below), after which nothing answers again.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px1_a_personal_connection_answers_only_while_its_owner_is_an_active_non_guest_member() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        px.channel_a,
        "PX1-6760-owner-note",
    )
    .await;
    let read = || {
        let client = client.clone();
        let base = base.clone();
        let bearer = px.bearer.clone();
        let channel = px.channel_a;
        async move {
            call_text_6760(
                &client,
                &base,
                &bearer,
                "oort_conversation_read",
                json!({"channelId": channel}),
            )
            .await
        }
    };
    let claim = || {
        let client = client.clone();
        let base = base.clone();
        let bearer = px.bearer.clone();
        async move {
            call_text_6760(
                &client,
                &base,
                &bearer,
                "oort_jobs_claim",
                json!({"limit": 5}),
            )
            .await
        }
    };
    let set_role = |role: String| {
        let su = su.clone();
        let (workspace, owner) = (px.workspace, px.fixture.human);
        async move {
            sqlx::query(
                "UPDATE workspace_membership SET role=$3::membership_role \
                  WHERE workspace_id=$1 AND member_id=$2",
            )
            .bind(workspace)
            .bind(owner)
            .bind(role)
            .execute(&su)
            .await
            .expect("set the owner's role");
        }
    };
    let set_status = |status: &'static str| {
        let su = su.clone();
        let (workspace, owner) = (px.workspace, px.fixture.human);
        async move {
            sqlx::query(
                "UPDATE member SET status=$3::member_status WHERE workspace_id=$1 AND id=$2",
            )
            .bind(workspace)
            .bind(owner)
            .bind(status)
            .execute(&su)
            .await
            .expect("set the owner's status");
        }
    };
    let original_role: String = sqlx::query_scalar(
        "SELECT role::text FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(px.workspace)
    .bind(px.fixture.human)
    .fetch_one(&su)
    .await
    .expect("owner role");

    // The per-tool identity read on its own (the admission check is the other layer).
    let token: Uuid = sqlx::query_scalar(
        "SELECT active_token_id FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(px.workspace)
    .bind(px.connection)
    .fetch_one(&su)
    .await
    .expect("active token");
    let identity = || {
        let su = su.clone();
        let (workspace, agent) = (px.workspace, px.agent);
        async move {
            let mut conn = su.acquire().await.expect("connection");
            momo_auth::resolve_hosted_tool_identity_in_tx(&mut conn, workspace, agent, token)
                .await
                .expect("identity read")
                .is_some()
        }
    };
    assert!(identity().await, "the owner stands: an identity");

    // (positive control) the owner stands: the connection reads.
    let (status, ok) = read().await;
    assert_eq!(status, 200, "{ok}");
    assert!(ok.contains("PX1-6760-owner-note"), "{ok}");

    // The owner made a guest: no read, no claim.
    set_role("guest".to_string()).await;
    assert!(!identity().await, "the owner is a guest: no identity");
    let (status, refused) = read().await;
    assert_ne!(status, 200, "{refused}");
    assert!(!refused.contains("PX1-6760-owner-note"));
    let (status, refused) = claim().await;
    assert_ne!(status, 200, "{refused}");
    set_role(original_role.clone()).await;
    let (status, again) = read().await;
    assert_eq!(status, 200, "{again}");

    // The owner suspended: the same.
    set_status("suspended").await;
    assert!(!identity().await, "the owner is suspended: no identity");
    let (status, refused) = read().await;
    assert_ne!(status, 200, "{refused}");
    assert!(!refused.contains("PX1-6760-owner-note"));
    set_status("active").await;
    let (status, again) = read().await;
    assert_eq!(status, 200, "{again}");
}

// ---- PX1 끝 문장 (#6760 fix2): the owner's departure stops the connection in the same tx ----

/// A member-owned variant of [`seed_px_6760`]: the personal connection belongs to a plain member
/// (so the workspace owner in the fixture can remove · suspend · demote them), with one waiting
/// 「확인 뒤 전달」 request and one waiting seat request on it. `personal = false` keeps the same
/// agent with `owner_human_id` = that member but no personal-external owner (the negative control:
/// selection is by the personal-external owner only).
struct Departing6760 {
    px: Px,
    owner: Uuid,
    owner_jwt: String,
}

async fn seed_departing_6760(
    su: &PgPool,
    client: &reqwest::Client,
    base: &str,
    personal: bool,
) -> Departing6760 {
    let px = seed_px_6760(su).await;
    let (owner, owner_jwt) = seed_human_2915(su, &px.fixture, "member", "OwnerM").await;
    add_member_2915(su, px.workspace, px.channel_a, owner).await;
    sqlx::query(
        "UPDATE agent SET owner_human_id=$3, personal_external_owner_id=$4 \
          WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .bind(owner)
    .bind(if personal { Some(owner) } else { None })
    .execute(su)
    .await
    .expect("hand the agent to the member owner");
    say_2915(
        client,
        base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        "PX1-6760-call",
    )
    .await;
    let message: Uuid = sqlx::query_scalar(
        "SELECT id FROM message WHERE workspace_id=$1 AND channel_id=$2 ORDER BY seq DESC LIMIT 1",
    )
    .bind(px.workspace)
    .bind(px.channel_a)
    .fetch_one(su)
    .await
    .expect("a message in channel A");
    sqlx::query(
        "INSERT INTO hosted_teammate_forward \
           (workspace_id, agent_member_id, connection_id, channel_id, message_id, \
            requester_member_id, expires_at, body_sha256) \
         VALUES ($1,$2,$3,$4,$5,$6, now() + interval '1 hour', sha256(convert_to('x','UTF8')))",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .bind(px.connection)
    .bind(px.channel_a)
    .bind(message)
    .bind(px.teammate)
    .execute(su)
    .await
    .expect("seed a waiting forward");
    let (seat_channel, _) = seed_public_channel_6760(su, px.workspace, "px1-seat").await;
    sqlx::query(
        "INSERT INTO hosted_seat_request \
           (workspace_id, connection_id, agent_member_id, channel_id, requested_by_member_id) \
         VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(px.workspace)
    .bind(px.connection)
    .bind(px.agent)
    .bind(seat_channel)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed a waiting seat request");
    Departing6760 {
        px,
        owner,
        owner_jwt,
    }
}

/// The facts PX1 names, read with the superuser: connection status, live credentials of the
/// connection, the dedicated agent's pause, waiting forwards and seat requests.
#[derive(Debug, PartialEq, Eq)]
struct Retired6760 {
    status: String,
    live_credentials: i64,
    paused: bool,
    pending_forwards: i64,
    pending_seats: i64,
}

async fn retired_facts_6760(su: &PgPool, px: &Px) -> Retired6760 {
    let status: String = sqlx::query_scalar(
        "SELECT status::text FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(px.workspace)
    .bind(px.connection)
    .fetch_one(su)
    .await
    .expect("connection status");
    let live_credentials: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
            AND revoked_at IS NULL",
    )
    .bind(px.workspace)
    .bind(px.connection)
    .fetch_one(su)
    .await
    .expect("live credentials");
    let paused: bool = sqlx::query_scalar(
        "SELECT paused FROM agent_profile WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(su)
    .await
    .expect("agent pause");
    let pending_forwards: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_teammate_forward \
          WHERE workspace_id=$1 AND agent_member_id=$2 AND status='pending'",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(su)
    .await
    .expect("pending forwards");
    let pending_seats: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_seat_request \
          WHERE workspace_id=$1 AND agent_member_id=$2 AND status='pending'",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(su)
    .await
    .expect("pending seat requests");
    Retired6760 {
        status,
        live_credentials,
        paused,
        pending_forwards,
        pending_seats,
    }
}

fn standing_6760() -> Retired6760 {
    Retired6760 {
        status: "active".into(),
        live_credentials: 1,
        paused: false,
        pending_forwards: 1,
        pending_seats: 1,
    }
}

fn retired_6760() -> Retired6760 {
    Retired6760 {
        status: "cleanup_pending".into(),
        live_credentials: 0,
        paused: true,
        pending_forwards: 0,
        pending_seats: 0,
    }
}

async fn send_6760(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: String,
    jwt: &str,
    body: Option<Value>,
) -> (u16, String) {
    let mut request = client.request(method, url).bearer_auth(jwt);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("request");
    let status = response.status().as_u16();
    (status, response.text().await.unwrap_or_default())
}

/// One owner-departure path end to end at its real route: before, the connection stands and
/// reads (positive control); the route answers 200; after, PX1's four effects hold (connection
/// `cleanup_pending`, live credentials 0, agent paused, waiting forward · seat requests 0), the
/// bearer is refused, and exactly one departure audit row names the cause. What the connection had
/// subscribed to is gone with one line that says why (ADR-0162 증보 21 DP8). `undo` (when given)
/// restores the person — the connection stays retired and the bearer stays refused.
/// A membership request at a route: method, url, the caller's token, an optional body.
type RouteCall6760 = (reqwest::Method, String, String, Option<Value>);

async fn assert_departure_retires_6760(
    path: &str,
    leave: impl FnOnce(&Departing6760, &str) -> RouteCall6760,
    undo: Option<fn(&Departing6760, &str) -> RouteCall6760>,
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let d = seed_departing_6760(&su, &client, &base, true).await;
    let read = || {
        call_text_6760(
            &client,
            &base,
            &d.px.bearer,
            "oort_conversation_read",
            json!({"channelId": d.px.channel_a}),
        )
    };
    assert_eq!(
        retired_facts_6760(&su, &d.px).await,
        standing_6760(),
        "{path}: before"
    );
    let (status, body) = read().await;
    assert_eq!(
        status, 200,
        "{path}: the owner stands, the connection reads: {body}"
    );
    sqlx::query(
        "INSERT INTO agent_port_event_subscription \
           (workspace_id, connection_id, subscription_id, callback_url, callback_host, \
            secret_sealed, expires_at, last_seen_inbox_seq) \
         VALUES ($1, $2, 'sub_' || replace($2::text, '-', ''), 'https://hook.example/events', \
                 'hook.example', decode(repeat('00', 32), 'hex'), now() + interval '1 day', 0)",
    )
    .bind(d.px.workspace)
    .bind(d.px.connection)
    .execute(&su)
    .await
    .expect("seed an event subscription");

    let (method, url, jwt, body) = leave(&d, &base);
    let (status, answer) = send_6760(&client, method, url, &jwt, body).await;
    assert_eq!(status, 200, "{path}: {answer}");
    assert_eq!(
        retired_facts_6760(&su, &d.px).await,
        retired_6760(),
        "{path}: after"
    );
    let (status, refused) = read().await;
    assert_ne!(status, 200, "{path}: the bearer is dead: {refused}");
    assert_eq!(
        audit_count_6760(
            &su,
            d.px.workspace,
            "hosted_agent.personal_external.owner_departed",
            "cause",
            path,
        )
        .await,
        1,
        "{path}: one departure row"
    );
    assert_eq!(
        audit_count_6760(
            &su,
            d.px.workspace,
            "hosted_agent.connection.disconnect_started",
            "trigger",
            path,
        )
        .await,
        1,
        "{path}: one disconnect row with the cause as its trigger"
    );
    let subscriptions: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_port_event_subscription WHERE connection_id = $1",
    )
    .bind(d.px.connection)
    .fetch_one(&su)
    .await
    .expect("subscriptions");
    let ended: Vec<Value> = sqlx::query_scalar(
        "SELECT detail - 'schema' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent_port.events.ended' AND target_id = $2",
    )
    .bind(d.px.workspace)
    .bind(d.px.connection)
    .fetch_all(&su)
    .await
    .expect("end lines");
    assert_eq!(
        (subscriptions, ended),
        (
            0,
            vec![json!({"host": "hook.example", "reason": "disconnected"})]
        ),
        "{path}"
    );

    if let Some(undo) = undo {
        let (method, url, jwt, body) = undo(&d, &base);
        let (status, answer) = send_6760(&client, method, url, &jwt, body).await;
        assert_eq!(status, 200, "{path} undo: {answer}");
        assert_eq!(
            retired_facts_6760(&su, &d.px).await,
            retired_6760(),
            "{path}: the person is back, the connection is not"
        );
        let (status, refused) = read().await;
        assert_ne!(
            status, 200,
            "{path}: still refused after the undo: {refused}"
        );
    }
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_removing_the_owner_retires_their_connection_in_the_same_transaction() {
    assert_departure_retires_6760(
        "owner_removed",
        |d, base| {
            (
                reqwest::Method::DELETE,
                format!(
                    "{base}/v1/workspaces/{}/members/{}",
                    d.px.workspace, d.owner
                ),
                d.px.fixture.human_jwt.clone(),
                None,
            )
        },
        None,
    )
    .await;
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_suspending_the_owner_retires_their_connection_and_reinstating_does_not_revive_it() {
    assert_departure_retires_6760(
        "owner_suspended",
        |d, base| {
            (
                reqwest::Method::POST,
                format!(
                    "{base}/v1/workspaces/{}/members/{}/suspend",
                    d.px.workspace, d.owner
                ),
                d.px.fixture.human_jwt.clone(),
                None,
            )
        },
        Some(|d, base| {
            (
                reqwest::Method::POST,
                format!(
                    "{base}/v1/workspaces/{}/members/{}/reinstate",
                    d.px.workspace, d.owner
                ),
                d.px.fixture.human_jwt.clone(),
                None,
            )
        }),
    )
    .await;
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_making_the_owner_a_guest_retires_their_connection_and_promoting_does_not_revive_it()
{
    assert_departure_retires_6760(
        "owner_made_guest",
        |d, base| {
            (
                reqwest::Method::PATCH,
                format!(
                    "{base}/v1/workspaces/{}/members/{}/role",
                    d.px.workspace, d.owner
                ),
                d.px.fixture.human_jwt.clone(),
                Some(json!({"role": "guest"})),
            )
        },
        Some(|d, base| {
            (
                reqwest::Method::PATCH,
                format!(
                    "{base}/v1/workspaces/{}/members/{}/role",
                    d.px.workspace, d.owner
                ),
                d.px.fixture.human_jwt.clone(),
                Some(json!({"role": "member"})),
            )
        }),
    )
    .await;
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_the_owner_leaving_retires_their_connection_in_the_same_transaction() {
    assert_departure_retires_6760(
        "owner_left",
        |d, base| {
            (
                reqwest::Method::DELETE,
                format!("{base}/v1/workspaces/{}/members/me", d.px.workspace),
                d.owner_jwt.clone(),
                None,
            )
        },
        None,
    )
    .await;
}

/// The negative controls: a change that does not end the owner's standing (another member
/// suspended, the owner promoted to admin) and the same suspension of a member whose agent is
/// **not** a personal external connection (owner_human_id only) leave the connection standing
/// and reading, with no departure row.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_other_membership_changes_and_team_connections_are_untouched() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();

    // (a) another member suspended · the owner made an admin.
    let d = seed_departing_6760(&su, &client, &base, true).await;
    let ws = d.px.workspace;
    let (status, body) = send_6760(
        &client,
        reqwest::Method::POST,
        format!(
            "{base}/v1/workspaces/{ws}/members/{}/suspend",
            d.px.teammate
        ),
        &d.px.fixture.human_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = send_6760(
        &client,
        reqwest::Method::PATCH,
        format!("{base}/v1/workspaces/{ws}/members/{}/role", d.owner),
        &d.px.fixture.human_jwt,
        Some(json!({"role": "admin"})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(retired_facts_6760(&su, &d.px).await, standing_6760());
    let (status, body) = call_text_6760(
        &client,
        &base,
        &d.px.bearer,
        "oort_conversation_read",
        json!({"channelId": d.px.channel_a}),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // (b) the agent's owner_human_id is the suspended member, but it is not a personal external
    // connection: nothing of it is retired.
    let t = seed_departing_6760(&su, &client, &base, false).await;
    let (status, body) = send_6760(
        &client,
        reqwest::Method::POST,
        format!(
            "{base}/v1/workspaces/{}/members/{}/suspend",
            t.px.workspace, t.owner
        ),
        &t.px.fixture.human_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let facts = retired_facts_6760(&su, &t.px).await;
    assert_eq!(facts.status, "active");
    assert_eq!(facts.live_credentials, 1);
    assert!(!facts.paused);
    for px in [&d.px, &t.px] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
                  AND action='hosted_agent.personal_external.owner_departed'",
            )
            .bind(px.workspace)
            .fetch_one(&su)
            .await
            .expect("departure rows"),
            0
        );
    }
}

// ---- T3 끝 (#6760 fix2): the sweep closes a request past its deadline once, and the teammate ----
// ---- is told once for every end that is not a forward.                                       ----

async fn end_notices_6760(su: &PgPool, workspace: Uuid, forward: Uuid) -> Vec<(Value, String)> {
    sqlx::query_as(
        "SELECT props, COALESCE(body, '') FROM message \
          WHERE workspace_id=$1 AND props->>'source' = 'server.teammate_forward_end.v1' \
            AND props->>'forward_id' = $2::text",
    )
    .bind(workspace)
    .bind(forward)
    .fetch_all(su)
    .await
    .expect("end notices")
}

async fn forward_status_6760(su: &PgPool, workspace: Uuid, forward: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM hosted_teammate_forward WHERE workspace_id=$1 AND id=$2")
        .bind(workspace)
        .bind(forward)
        .fetch_one(su)
        .await
        .expect("forward status")
}

/// The confirm card carries its deadline; a request nobody decided is closed by the periodic
/// pass (`expired`, job 0) exactly once — a second pass and a later decision add no audit row and
/// no second line — and its teammate gets one line naming the call and the reason, never the
/// call's text. A declined request gets its one line too; a forwarded one gets none.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn t_t3_b_a_request_past_its_deadline_is_closed_by_the_sweep_once_and_its_teammate_told_once()
{
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app.clone(), true).await;
    let client = reqwest::Client::new();
    let ws = px.workspace;
    sqlx::query(
        "UPDATE hosted_channel_call_policy SET value='confirm_first' \
          WHERE workspace_id=$1 AND agent_member_id=$2 AND channel_id=$3",
    )
    .bind(ws)
    .bind(px.agent)
    .bind(px.channel_a)
    .execute(&su)
    .await
    .expect("confirm first in A");
    let ask = |n: u32| {
        let client = client.clone();
        let base = base.clone();
        let jwt = px.teammate_jwt.clone();
        let channel = px.channel_a;
        let body = format!("@{} {ASK_A} {n}", px.handle_name);
        async move { say_2915(&client, &base, &jwt, ws, channel, &body).await }
    };
    let newest_pending = || {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM hosted_teammate_forward WHERE workspace_id=$1 AND status='pending' \
                  ORDER BY created_at DESC LIMIT 1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("a pending forward")
        }
    };
    let decide = |id: Uuid, forward: bool| {
        let client = client.clone();
        let base = base.clone();
        let jwt = px.owner_jwt.clone();
        async move {
            post_json_6760(
                &client,
                &base,
                &jwt,
                &format!("/v1/workspaces/{ws}/teammate-forwards/{id}/decision"),
                json!({"forward": forward}),
            )
            .await
        }
    };
    let expired_rows = || audit_count_6760(&su, ws, "agent.teammate_call", "outcome", "expired");
    let touched = momo_server::attachment_reclaim::TouchedWorkspaces::default();
    touched.touch(ws);

    // (1) the card carries its deadline.
    ask(1).await;
    let first = newest_pending().await;
    let (card_deadline, stored_deadline): (Option<i64>, i64) = sqlx::query_as(
        "SELECT (m.props->>'expires_at_ms')::bigint, \
                (extract(epoch FROM f.expires_at) * 1000)::bigint \
           FROM message m JOIN hosted_teammate_forward f \
             ON f.workspace_id = m.workspace_id AND f.id::text = m.props->>'forward_id' \
          WHERE m.workspace_id=$1 AND f.id=$2 \
            AND m.props->>'source' = 'server.teammate_forward.v1'",
    )
    .bind(ws)
    .bind(first)
    .fetch_one(&su)
    .await
    .expect("the confirm card");
    let card_deadline = card_deadline.expect("the card names its deadline");
    assert!(
        (card_deadline - stored_deadline).abs() <= 1,
        "{card_deadline} vs {stored_deadline}"
    );

    // (2) before its deadline the pass leaves it alone (negative control).
    let mut cursor = None;
    momo_server::status_reaction_sweep::sweep_once(&touched, &app, &mut cursor).await;
    assert_eq!(forward_status_6760(&su, ws, first).await, "pending");
    assert_eq!(expired_rows().await, 0);
    assert!(end_notices_6760(&su, ws, first).await.is_empty());

    // (3) past its deadline: one pass closes it, one row, one line; a second pass adds nothing.
    sqlx::query(
        "UPDATE hosted_teammate_forward SET expires_at = now() - interval '1 second' \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(ws)
    .bind(first)
    .execute(&su)
    .await
    .expect("age the request");
    let mut cursor = None;
    momo_server::status_reaction_sweep::sweep_once(&touched, &app, &mut cursor).await;
    assert_eq!(forward_status_6760(&su, ws, first).await, "expired");
    assert_eq!(expired_rows().await, 1);
    let mut cursor = None;
    momo_server::status_reaction_sweep::sweep_once(&touched, &app, &mut cursor).await;
    assert_eq!(
        expired_rows().await,
        1,
        "a second pass closes nothing twice"
    );
    let notices = end_notices_6760(&su, ws, first).await;
    assert_eq!(notices.len(), 1, "{notices:?}");
    let (props, body) = &notices[0];
    assert_eq!(props["reason"], "expired");
    assert_eq!(props["notice_for_member_id"], json!(px.teammate));
    assert!(props["trigger_message_id"].is_string());
    assert!(
        !body.contains(ASK_A) && !props.to_string().contains(ASK_A),
        "no call text"
    );
    // A decision after the sweep changes nothing either.
    let (status, late) = decide(first, true).await;
    assert_eq!(status, 200, "{late}");
    assert_eq!(late["status"], "decided", "{late}");
    assert_eq!(expired_rows().await, 1);
    assert_eq!(end_notices_6760(&su, ws, first).await.len(), 1);
    assert_eq!(agent_jobs_6760(&su, &px).await, 0);

    // (4) declined: one line with its reason; (5) forwarded: none.
    ask(2).await;
    let second = newest_pending().await;
    let (status, declined) = decide(second, false).await;
    assert_eq!(status, 200, "{declined}");
    let notices = end_notices_6760(&su, ws, second).await;
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!(notices[0].0["reason"], "declined");
    ask(3).await;
    let third = newest_pending().await;
    let (status, forwarded) = decide(third, true).await;
    assert_eq!(status, 200, "{forwarded}");
    assert_eq!(forwarded["status"], "forwarded", "{forwarded}");
    assert!(
        end_notices_6760(&su, ws, third).await.is_empty(),
        "a forward is not told"
    );
    // The forwarded run reads as forwarded by the owner on the people's progress read.
    let third_message: Uuid = sqlx::query_scalar(
        "SELECT message_id FROM hosted_teammate_forward WHERE workspace_id=$1 AND id=$2",
    )
    .bind(ws)
    .bind(third)
    .fetch_one(&su)
    .await
    .expect("the forwarded call");
    let (status, progress) = get_json_6760(
        &client,
        &base,
        &px.owner_jwt,
        &format!(
            "/v1/workspaces/{ws}/channels/{}/agent-runs/progress",
            px.channel_a
        ),
    )
    .await;
    assert_eq!(status, 200, "{progress}");
    let run = progress["runs"]
        .as_array()
        .expect("runs")
        .iter()
        .find(|run| run["triggerMessageId"] == json!(third_message))
        .cloned()
        .expect("the forwarded run is listed");
    assert_eq!(run["invokerRelation"], "teammate", "{run}");
    assert_eq!(run["forwardedByOwner"], true, "{run}");

    // (6) a request whose channel was archived since: the sweep still closes it (one row), the
    // line is skipped, and the pass is not stuck on it.
    ask(4).await;
    let fourth = newest_pending().await;
    sqlx::query(
        "UPDATE hosted_teammate_forward SET expires_at = now() - interval '1 second' \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(ws)
    .bind(fourth)
    .execute(&su)
    .await
    .expect("age the fourth request");
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id=$1 AND id=$2")
        .bind(ws)
        .bind(px.channel_a)
        .execute(&su)
        .await
        .expect("archive A");
    let mut cursor = None;
    momo_server::status_reaction_sweep::sweep_once(&touched, &app, &mut cursor).await;
    assert_eq!(forward_status_6760(&su, ws, fourth).await, "expired");
    assert_eq!(expired_rows().await, 2);
    assert!(end_notices_6760(&su, ws, fourth).await.is_empty());
}

async fn get_json_6760(
    client: &reqwest::Client,
    base: &str,
    jwt: &str,
    path: &str,
) -> (u16, Value) {
    let response = client
        .get(format!("{base}{path}"))
        .bearer_auth(jwt)
        .send()
        .await
        .expect("request");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// The reads the settings screen and the mention picker use (#6760 fix2): a channel's
/// teammate-call values go to a person who reads the channel now — the owner and a teammate in
/// it — with the agent, its owner and the value only; a guest in the channel and a member outside
/// it get the not-found answer. The run progress read carries the caller (owner / teammate and the
/// name) for a member's own external connection's run, and nothing once the agent is not one.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn t1_px3_channel_values_and_run_callers_are_read_by_channel_readers_only() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let ws = px.workspace;
    let values = |channel: Uuid| format!("/v1/workspaces/{ws}/channels/{channel}/teammate-calls");

    // (가) the owner and a teammate in A read the same three fields; B (no row) reads owner_only.
    // #6976: plus what this reader's call does here and the read tier said wide (T2).
    let expected_a = json!([{
        "agentMemberId": px.agent,
        "ownerMemberId": px.fixture.human,
        "value": "teammates",
        "canCall": true,
        "confirmFirst": false,
        "readTier": "history",
    }]);
    for jwt in [&px.owner_jwt, &px.teammate_jwt] {
        let (status, body) = get_json_6760(&client, &base, jwt, &values(px.channel_a)).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["channelId"], json!(px.channel_a));
        assert_eq!(body["agents"], expected_a, "{body}");
    }
    let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &values(px.channel_b)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["agents"][0]["value"], "owner_only", "{body}");
    // The teammate is not in B: the answer a missing channel gets.
    let (status, body) =
        get_json_6760(&client, &base, &px.teammate_jwt, &values(px.channel_b)).await;
    assert_eq!(status, 404, "{body}");
    // A guest in A: no owner is named to a guest.
    let (guest, guest_jwt) = seed_human_2915(&su, &px.fixture, "guest", "Guest").await;
    add_member_2915(&su, ws, px.channel_a, guest).await;
    let (status, body) = get_json_6760(&client, &base, &guest_jwt, &values(px.channel_a)).await;
    assert_eq!(status, 404, "{body}");
    assert!(!body.to_string().contains(&px.fixture.human.to_string()));

    // (다) the run progress read names the caller of the personal connection's runs.
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        ws,
        px.channel_a,
        &format!("@{} owner ask", px.handle_name),
    )
    .await;
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        ws,
        px.channel_a,
        &format!("@{} {ASK_A}", px.handle_name),
    )
    .await;
    let progress = format!(
        "/v1/workspaces/{ws}/channels/{}/agent-runs/progress",
        px.channel_a
    );
    let callers = |body: &Value| -> Vec<(Value, Value, Value)> {
        body["runs"]
            .as_array()
            .expect("runs")
            .iter()
            .filter(|run| run["agentMemberId"] == json!(px.agent))
            .map(|run| {
                (
                    run["invokerRelation"].clone(),
                    run["invokerDisplayName"].clone(),
                    run["forwardedByOwner"].clone(),
                )
            })
            .collect()
    };
    let (status, body) = get_json_6760(&client, &base, &px.teammate_jwt, &progress).await;
    assert_eq!(status, 200, "{body}");
    let mut seen = callers(&body);
    seen.sort_by_key(|caller| caller.0.to_string());
    assert_eq!(seen.len(), 2, "{body}");
    assert_eq!(seen[0].0, "owner");
    assert_eq!(seen[1].0, "teammate");
    assert_eq!(seen[1].1, "Teammate");
    assert!(
        seen.iter().all(|caller| caller.2.is_null()),
        "no forward here: {body}"
    );
    // A guest in A sees the same runs but no caller: no owner is named to a guest.
    let (status, body) = get_json_6760(&client, &base, &guest_jwt, &progress).await;
    assert_eq!(status, 200, "{body}");
    let seen = callers(&body);
    assert_eq!(seen.len(), 2, "{body}");
    assert!(
        seen.iter()
            .all(|caller| caller.0.is_null() && caller.1.is_null()),
        "{body}"
    );
    // (control) the same runs once the agent is not a personal external connection: no caller.
    set_personal_owner_6760(&su, &px, None).await;
    let (status, body) = get_json_6760(&client, &base, &px.teammate_jwt, &progress).await;
    assert_eq!(status, 200, "{body}");
    let seen = callers(&body);
    assert_eq!(seen.len(), 2, "{body}");
    assert!(
        seen.iter()
            .all(|caller| caller.0.is_null() && caller.1.is_null()),
        "{body}"
    );
}

/// PX1 끝 문장 for the two other live states: a `detected` personal connection goes through the
/// same disconnect start (`cleanup_pending`, credentials 0, agent paused), a `pairing_pending` one
/// through the pairing lifecycle's retire (`expired`), when its owner is removed.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px_t8_a_detected_or_pairing_connection_is_retired_too() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    for (state, retired) in [
        ("detected", "cleanup_pending"),
        ("pairing_pending", "expired"),
    ] {
        let d = seed_departing_6760(&su, &client, &base, true).await;
        let ws = d.px.workspace;
        if state == "detected" {
            sqlx::query(
                "UPDATE hosted_agent_connection SET status='detected' \
                  WHERE workspace_id=$1 AND id=$2",
            )
            .bind(ws)
            .bind(d.px.connection)
            .execute(&su)
            .await
            .expect("make the connection detected");
        } else {
            sqlx::query(
                "UPDATE token SET revoked_at = now() WHERE workspace_id=$1 AND hosted_connection_id=$2",
            )
            .bind(ws)
            .bind(d.px.connection)
            .execute(&su)
            .await
            .expect("no credential while pairing");
            sqlx::query(
                "UPDATE hosted_agent_connection SET status='pairing_pending', active_token_id=NULL, \
                   pairing_consumed_at=NULL, detected_at=NULL, detected_by=NULL, \
                   confirmed_by=NULL, confirmed_at=NULL, proved_at=NULL, proved_by=NULL, \
                   pairing_challenge_hash=digest($3::text,'sha256'), \
                   pairing_expires_at=now() + interval '1 hour' \
                  WHERE workspace_id=$1 AND id=$2",
            )
            .bind(ws)
            .bind(d.px.connection)
            .bind(format!("pairing-{}", Uuid::new_v4()))
            .execute(&su)
            .await
            .expect("make the connection pairing_pending");
        }
        let (status, body) = send_6760(
            &client,
            reqwest::Method::DELETE,
            format!("{base}/v1/workspaces/{ws}/members/{}", d.owner),
            &d.px.fixture.human_jwt,
            None,
        )
        .await;
        assert_eq!(status, 200, "{state}: {body}");
        let facts = retired_facts_6760(&su, &d.px).await;
        assert_eq!(facts.status, retired, "{state}");
        assert_eq!(facts.live_credentials, 0, "{state}");
        assert!(facts.paused, "{state}");
        assert_eq!(facts.pending_forwards, 0, "{state}");
        assert_eq!(facts.pending_seats, 0, "{state}");
    }
}

// ---------------------------------------------------------------------------------------------
// #6976 — the two reads of the per-channel value (ADR-0193 D19 증보 T1 · T2, ADR-0229 R96)
// ---------------------------------------------------------------------------------------------

async fn put_value_6976(
    client: &reqwest::Client,
    base: &str,
    px: &Px,
    channel: Uuid,
    value: &str,
) -> u16 {
    client
        .put(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}/channels/{channel}/teammate-call",
            px.workspace, px.connection
        ))
        .bearer_auth(&px.owner_jwt)
        .json(&json!({ "value": value }))
        .send()
        .await
        .expect("put teammate-call value")
        .status()
        .as_u16()
}

/// One reader's `(canCall, confirmFirst)` for the personal agent in a channel read.
fn call_facts_6976(body: &Value, agent: Uuid) -> (Value, Value) {
    let entry = body["agents"]
        .as_array()
        .expect("agents")
        .iter()
        .find(|entry| entry["agentMemberId"] == json!(agent))
        .unwrap_or_else(|| panic!("agent missing: {body}"));
    (entry["canCall"].clone(), entry["confirmFirst"].clone())
}

/// The owner's read lists the connection's seated channels and values; the channel read tells
/// each reader what their own call does, and a change shows on the very next read. Owner-only,
/// caller-relative and no existence leak: a teammate, an admin, a guest, the agent's own
/// credential and another workspace get the answer a missing connection / channel gets.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn e2_owner_and_channel_reads_follow_the_value_and_refuse_everyone_else() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let ws = px.workspace;
    let own = format!(
        "/v1/workspaces/{ws}/hosted-agent-connections/{}/teammate-calls",
        px.connection
    );
    let values = |channel: Uuid| format!("/v1/workspaces/{ws}/channels/{channel}/teammate-calls");
    let channels_of = |body: &Value| -> Vec<(String, String, bool, Option<String>)> {
        let mut seen: Vec<_> = body["channels"]
            .as_array()
            .unwrap_or_else(|| panic!("channels: {body}"))
            .iter()
            .map(|entry| {
                (
                    entry["channelId"].as_str().expect("channelId").to_string(),
                    entry["value"].as_str().expect("value").to_string(),
                    entry["ownerInChannel"].as_bool().expect("ownerInChannel"),
                    entry["readTier"].as_str().map(str::to_string),
                )
            })
            .collect();
        seen.sort();
        seen
    };
    let expect_channels = |a: &str, b: &str| {
        let mut want = vec![
            (
                px.channel_a.to_string(),
                a.to_string(),
                true,
                Some("history".to_string()),
            ),
            (
                px.channel_b.to_string(),
                b.to_string(),
                true,
                Some("history".to_string()),
            ),
        ];
        want.sort();
        want
    };

    // (가) the owner reads both seated channels: A 「팀원도」, B no row = 「주인만」.
    let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["connectionId"], json!(px.connection));
    assert_eq!(
        channels_of(&body),
        expect_channels("teammates", "owner_only"),
        "{body}"
    );

    // (나) caller-relative: in A the teammate's call becomes a job, the owner's is the owner's.
    for jwt in [&px.owner_jwt, &px.teammate_jwt] {
        let (status, body) = get_json_6760(&client, &base, jwt, &values(px.channel_a)).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            call_facts_6976(&body, px.agent),
            (json!(true), json!(false)),
            "{body}"
        );
    }

    // (다) 「확인 뒤 전달」: the next reads say it — confirm for the teammate, not for the owner.
    assert_eq!(
        put_value_6976(&client, &base, &px, px.channel_a, "confirm_first").await,
        200
    );
    let (_, body) = get_json_6760(&client, &base, &px.teammate_jwt, &values(px.channel_a)).await;
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(true), json!(true)),
        "{body}"
    );
    assert_eq!(body["agents"][0]["value"], "confirm_first", "{body}");
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &values(px.channel_a)).await;
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(true), json!(false)),
        "{body}"
    );
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(
        channels_of(&body),
        expect_channels("confirm_first", "owner_only"),
        "{body}"
    );

    // (라) 「주인만」: the teammate cannot call (closed, no reason), the owner still can.
    assert_eq!(
        put_value_6976(&client, &base, &px, px.channel_a, "owner_only").await,
        200
    );
    let (_, body) = get_json_6760(&client, &base, &px.teammate_jwt, &values(px.channel_a)).await;
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(false), json!(false)),
        "{body}"
    );
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &values(px.channel_a)).await;
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(true), json!(false)),
        "{body}"
    );
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(
        channels_of(&body),
        expect_channels("owner_only", "owner_only"),
        "{body}"
    );
    assert_eq!(
        put_value_6976(&client, &base, &px, px.channel_a, "teammates").await,
        200
    );

    // (마) the owner's read is the owner's: a teammate, a workspace admin and a guest get the
    // answer a connection that does not exist gets — status and body alike.
    let (missing_status, missing_body) = get_json_6760(
        &client,
        &base,
        &px.teammate_jwt,
        &format!(
            "/v1/workspaces/{ws}/hosted-agent-connections/{}/teammate-calls",
            Uuid::new_v4()
        ),
    )
    .await;
    assert_eq!(missing_status, 404, "{missing_body}");
    let (admin, admin_jwt) = seed_human_2915(&su, &px.fixture, "admin", "Admin").await;
    add_member_2915(&su, ws, px.channel_a, admin).await;
    let (guest, guest_jwt) = seed_human_2915(&su, &px.fixture, "guest", "Guest").await;
    add_member_2915(&su, ws, px.channel_a, guest).await;
    for jwt in [&px.teammate_jwt, &admin_jwt, &guest_jwt] {
        let (status, body) = get_json_6760(&client, &base, jwt, &own).await;
        assert_eq!((status, &body), (missing_status, &missing_body));
    }
    // A guest in A reads no channel value either, and the answer is a missing channel's.
    let (missing_channel_status, missing_channel_body) =
        get_json_6760(&client, &base, &guest_jwt, &values(Uuid::new_v4())).await;
    assert_eq!(missing_channel_status, 404, "{missing_channel_body}");
    let (status, body) = get_json_6760(&client, &base, &guest_jwt, &values(px.channel_a)).await;
    assert_eq!(
        (status, &body),
        (missing_channel_status, &missing_channel_body)
    );
    // A non-member of B: the same answer as a channel that does not exist.
    let (status, body) =
        get_json_6760(&client, &base, &px.teammate_jwt, &values(px.channel_b)).await;
    assert_eq!(
        (status, &body),
        (missing_channel_status, &missing_channel_body)
    );
    // (control) the admin in A reads A — the refusals above are the reads' own, not the fixture's.
    let (status, body) = get_json_6760(&client, &base, &admin_jwt, &values(px.channel_a)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(true), json!(false)),
        "{body}"
    );

    // (바) the agent's own credential reads neither (people's reads).
    for path in [own.clone(), values(px.channel_a)] {
        let (status, body) = get_json_6760(&client, &base, &px.bearer, &path).await;
        assert_eq!(status, 403, "{path}: {body}");
        assert!(
            !body.to_string().contains(&px.fixture.human.to_string()),
            "{body}"
        );
    }

    // (사) another workspace's owner reaches neither read here, and this owner none there.
    let other = seed(&su).await;
    for (jwt, path) in [
        (&other.human_jwt, own.clone()),
        (&other.human_jwt, values(px.channel_a)),
        (
            &px.owner_jwt,
            format!(
                "/v1/workspaces/{}/hosted-agent-connections/{}/teammate-calls",
                other.workspace, px.connection
            ),
        ),
        (
            &px.owner_jwt,
            format!(
                "/v1/workspaces/{}/channels/{}/teammate-calls",
                other.workspace, px.channel_a
            ),
        ),
    ] {
        let (status, body) = get_json_6760(&client, &base, jwt, &path).await;
        assert_eq!(status, 403, "{path}: {body}");
        assert!(!body.to_string().contains(&px.agent.to_string()), "{body}");
    }
    // In its own workspace, the other owner naming this connection / channel gets exactly the
    // answer a random id gets: tenant isolation, not a different refusal, so nothing leaks.
    let other_ws = other.workspace;
    for (named, random) in [
        (
            format!(
                "/v1/workspaces/{other_ws}/hosted-agent-connections/{}/teammate-calls",
                px.connection
            ),
            format!(
                "/v1/workspaces/{other_ws}/hosted-agent-connections/{}/teammate-calls",
                Uuid::new_v4()
            ),
        ),
        (
            format!(
                "/v1/workspaces/{other_ws}/channels/{}/teammate-calls",
                px.channel_a
            ),
            format!(
                "/v1/workspaces/{other_ws}/channels/{}/teammate-calls",
                Uuid::new_v4()
            ),
        ),
    ] {
        let (status, body) = get_json_6760(&client, &base, &other.human_jwt, &named).await;
        let (random_status, random_body) =
            get_json_6760(&client, &base, &other.human_jwt, &random).await;
        assert_eq!(status, 404, "{named}: {body}");
        assert_eq!((status, &body), (random_status, &random_body), "{named}");
    }

    // (아) the owner no longer standing (a guest now): nobody calls, the owner's read is gone.
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(ws)
    .bind(px.fixture.human)
    .execute(&su)
    .await
    .expect("owner becomes a guest");
    let (_, body) = get_json_6760(&client, &base, &px.teammate_jwt, &values(px.channel_a)).await;
    assert_eq!(
        call_facts_6976(&body, px.agent),
        (json!(false), json!(false)),
        "{body}"
    );
    let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!((status, &body), (missing_status, &missing_body));
}

/// With the member-registration switch off (its default), the reads open nothing: a team
/// connection is no owner's own (its creator gets the missing-connection answer), a channel where
/// only a team connection sits lists no agent, and reading writes no value row and no audit row.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn e2_with_registration_off_the_reads_open_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let ws = fixture.workspace;
    let switch: Option<Value> = sqlx::query_scalar(
        "SELECT settings->'member_personal_hosted_connections' FROM workspace WHERE id=$1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("read the switch");
    assert!(
        switch.is_none() || switch == Some(json!(false)),
        "{switch:?}"
    );
    let (status, body) = get_json_6760(
        &client,
        &base,
        &fixture.human_jwt,
        &format!(
            "/v1/workspaces/{ws}/hosted-agent-connections/{}/teammate-calls",
            fixture.hosted_connection
        ),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    let (status, body) = get_json_6760(
        &client,
        &base,
        &fixture.human_jwt,
        &format!(
            "/v1/workspaces/{ws}/channels/{}/teammate-calls",
            fixture.channel
        ),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["agents"], json!([]), "{body}");
    let rows: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM hosted_channel_call_policy WHERE workspace_id=$1) \
              + (SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
                   AND action LIKE 'agent.teammate_call%')",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("count rows");
    assert_eq!(rows, 0);
}

// ---------------------------------------------------------------------------------------------
// #7075 — the member registration switch off pauses every personal door (ADR-0162 증보 13
// 「되돌리기」, ADR-0229 R87): the two reads, the owner's work request, the thread wake, the
// confirm-first forward, the 「맡기기」 candidates. Team connections stay; switching back restores.
// ---------------------------------------------------------------------------------------------

async fn work_request_7075(
    client: &reqwest::Client,
    base: &str,
    jwt: &str,
    workspace: Uuid,
    channel: Uuid,
    agent: Uuid,
) -> (u16, Value) {
    post_json_6760(
        client,
        base,
        jwt,
        &format!("/v1/workspaces/{workspace}/channels/{channel}/agent-runs"),
        json!({
            "agent_member_id": agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "정리", "brief": "열린 일을 정리해 주세요"},
        }),
    )
    .await
}

async fn agent_runs_7075(su: &PgPool, workspace: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(workspace)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("run count")
}

/// The channel read's `canCall` equals the switch for the owner and the teammate (the mention
/// pass's own predicate); the owner's work request on the personal connection is refused with
/// the switch off — no run, no job — while the team connection's request in the same channel is
/// created; switched back on, the owner's request is created again.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_7075_reads_and_the_owners_work_request_follow_the_switch() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let (ws, channel, team) = (px.workspace, px.channel_a, px.fixture.hosted_agent);
    let read = format!("/v1/workspaces/{ws}/channels/{channel}/teammate-calls");

    for enabled in [false, true] {
        set_registration_6984(&su, ws, enabled).await;
        for jwt in [&px.owner_jwt, &px.teammate_jwt] {
            let (status, body) = get_json_6760(&client, &base, jwt, &read).await;
            assert_eq!(status, 200, "{body}");
            let (can_call, confirm_first) = call_facts_6976(&body, px.agent);
            assert_eq!(can_call, json!(enabled), "switch {enabled}: {body}");
            assert_eq!(confirm_first, json!(false), "{body}");
        }

        let runs_before = agent_runs_7075(&su, ws, px.agent).await;
        let jobs_before = agent_jobs_6760(&su, &px).await;
        let (status, body) =
            work_request_7075(&client, &base, &px.owner_jwt, ws, channel, px.agent).await;
        if enabled {
            assert_eq!(status, 201, "switch on: {body}");
            assert_eq!(agent_runs_7075(&su, ws, px.agent).await, runs_before + 1);
            assert_eq!(agent_jobs_6760(&su, &px).await, jobs_before + 1);
        } else {
            assert_eq!(status, 403, "switch off: {body}");
            assert_eq!(
                body["error"]["code"],
                momo_agent::teammate_call::CODE_PERSONAL_EXTERNAL_DISABLED,
                "{body}"
            );
            assert_eq!(agent_runs_7075(&su, ws, px.agent).await, runs_before);
            assert_eq!(agent_jobs_6760(&su, &px).await, jobs_before);
            // The team connection in the same channel does not read the switch.
            let team_runs = agent_runs_7075(&su, ws, team).await;
            let (status, body) =
                work_request_7075(&client, &base, &px.teammate_jwt, ws, channel, team).await;
            assert_eq!(status, 201, "team connection: {body}");
            assert_eq!(agent_runs_7075(&su, ws, team).await, team_runs + 1);
        }
    }
}

/// A teammate's plain reply in the personal agent's own thread (a thread wake, T6) makes no job
/// with the switch off and one once it is back on.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_7075_the_thread_wake_follows_the_switch() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app.clone(), true).await;
    let client = reqwest::Client::new();
    let (ws, channel, agent) = (px.workspace, px.channel_a, px.agent);
    let root = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let mut message =
                momo_messaging::NewMessage::text(channel, agent, "끝났어요".to_string());
            message.client_msg_id = Some(Uuid::new_v4());
            let sent = momo_messaging::send_message_in_tx(conn, ws, message).await?;
            Ok(sent.message.id)
        })
    })
    .await
    .expect("the agent opens the thread");
    let reply = |text: &'static str| {
        let (client, base, jwt) = (client.clone(), base.clone(), px.teammate_jwt.clone());
        async move {
            let (status, body) = post_json_6760(
                &client,
                &base,
                &jwt,
                &format!("/v1/workspaces/{ws}/channels/{channel}/messages"),
                json!({"clientMsgId": Uuid::new_v4(), "body": text, "rootId": root}),
            )
            .await;
            assert_eq!(status, 201, "{body}");
        }
    };

    set_registration_6984(&su, ws, false).await;
    reply("로그도 봐 줄래요?").await;
    assert_eq!(agent_jobs_6760(&su, &px).await, 0, "switch off: no wake");
    set_registration_6984(&su, ws, true).await;
    reply("이것도 봐 줄래요?").await;
    assert_eq!(agent_jobs_6760(&su, &px).await, 1, "switch on: one wake");
}

/// A confirm-first request raised while the switch was on, forwarded after it was turned off:
/// not forwarded, no job. Switched back on, a new request forwarded makes exactly one job.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_7075_a_forward_after_the_switch_is_off_makes_no_job() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let ws = px.workspace;
    assert_eq!(
        put_value_6976(&client, &base, &px, px.channel_a, "confirm_first").await,
        200
    );
    let pending = || async {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM hosted_teammate_forward WHERE workspace_id=$1 AND status='pending' \
              ORDER BY created_at",
        )
        .bind(ws)
        .fetch_all(&su)
        .await
        .expect("pending forwards");
        ids
    };
    let ask_and_forward = |n: u32| {
        let (client, base) = (client.clone(), base.clone());
        let (teammate_jwt, owner_jwt) = (px.teammate_jwt.clone(), px.owner_jwt.clone());
        let body = format!("@{} 부탁 {n}", px.handle_name);
        let channel = px.channel_a;
        async move {
            say_2915(&client, &base, &teammate_jwt, ws, channel, &body).await;
            (client, base, owner_jwt)
        }
    };

    let (c, b, owner_jwt) = ask_and_forward(1).await;
    let first = pending().await;
    assert_eq!(first.len(), 1);
    set_registration_6984(&su, ws, false).await;
    let (status, decided) = post_json_6760(
        &c,
        &b,
        &owner_jwt,
        &format!(
            "/v1/workspaces/{ws}/teammate-forwards/{}/decision",
            first[0]
        ),
        json!({"forward": true}),
    )
    .await;
    assert_eq!(status, 200, "{decided}");
    assert_ne!(decided["status"], "forwarded", "{decided}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 0);

    set_registration_6984(&su, ws, true).await;
    let (c, b, owner_jwt) = ask_and_forward(2).await;
    let second = pending().await;
    assert_eq!(second.len(), 1);
    let (status, decided) = post_json_6760(
        &c,
        &b,
        &owner_jwt,
        &format!(
            "/v1/workspaces/{ws}/teammate-forwards/{}/decision",
            second[0]
        ),
        json!({"forward": true}),
    )
    .await;
    assert_eq!(status, 200, "{decided}");
    assert_eq!(decided["status"], "forwarded", "{decided}");
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
}

/// (Low) The 「맡기기」 candidates list the owner's own connection only while the switch is on;
/// every other candidate is the same either way.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_7075_the_hand_over_candidates_follow_the_switch() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let (ws, channel, owner) = (px.workspace, px.channel_a, px.fixture.human);
    let candidates = |app: PgPool| async move {
        let rows = momo_db::with_tenant_tx(&app, ws, move |conn| {
            Box::pin(
                momo_workspace_actions::team_ai::delegation_candidates_in_tx(
                    conn,
                    ws,
                    Uuid::nil(),
                    channel,
                    owner,
                ),
            )
        })
        .await
        .expect("candidates");
        rows.into_iter().map(|(id, _, _)| id).collect::<Vec<Uuid>>()
    };
    set_registration_6984(&su, ws, true).await;
    let on = candidates(app.clone()).await;
    assert!(on.contains(&px.agent), "switch on: {on:?}");
    set_registration_6984(&su, ws, false).await;
    let off = candidates(app.clone()).await;
    assert!(!off.contains(&px.agent), "switch off: {off:?}");
    let others: Vec<Uuid> = on.into_iter().filter(|id| *id != px.agent).collect();
    assert_eq!(off, others);
}

/// M-1 of #7075: a job queued while the switch was on is held at the claim once it is off —
/// nothing handed over, the job still `pending` and its run still queued (not closed) — and is
/// handed over once the switch is back on.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn registration_7075_a_queued_job_is_held_at_the_claim_and_delivered_after_switching_back() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let (ws, channel) = (px.workspace, px.channel_a);
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        ws,
        channel,
        &format!("@{} queued before the switch", px.handle_name),
    )
    .await;
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
    // (waiting = pending · no live lease · run queued, leased = a live claim lease, all jobs).
    // A claim is a lease on the row: the job stays `pending` and its run `queued` until the
    // agent starts it, so "handed over" is the live lease, not a status change.
    let jobs = || async {
        let row: (i64, i64, i64) = sqlx::query_as(
            "SELECT count(*) FILTER (WHERE o.status='pending' AND r.status::text='queued' \
                                       AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now())), \
                    count(*) FILTER (WHERE o.status='pending' AND o.lease_owner IS NOT NULL \
                                       AND o.lease_expires_at > now()), \
                    count(*) \
               FROM outbox o JOIN agent_run r \
                 ON r.workspace_id = o.workspace_id AND r.id::text = lower(o.payload->>'run_id') \
              WHERE o.workspace_id=$1 AND o.kind='agent_job' AND o.partition_key=$2",
        )
        .bind(ws)
        .bind(px.agent)
        .fetch_one(&su)
        .await
        .expect("job state");
        row
    };
    assert_eq!(jobs().await, (1, 0, 1));

    set_registration_6984(&su, ws, false).await;
    assert!(
        claim_channels_2915(&client, &base, &px.bearer)
            .await
            .is_empty(),
        "switch off: nothing handed over"
    );
    assert_eq!(
        jobs().await,
        (1, 0, 1),
        "switch off: the job waits unleased, not closed"
    );

    set_registration_6984(&su, ws, true).await;
    assert_eq!(
        claim_channels_2915(&client, &base, &px.bearer).await,
        vec![channel.to_string().to_lowercase()],
        "switch on: the waiting job is handed over"
    );
    assert_eq!(
        jobs().await,
        (0, 1, 1),
        "switch on: the same one job is leased, no second job"
    );
}

/// #7108 (ADR-0229 R97): the requester reads their own seat requests on the connection —
/// pending and decided, newest first, with channel · status · decided time — while a teammate, an
/// admin in the channel, a guest, the agent's credential and another workspace get the answer a
/// missing connection gets. A channel the requester has left drops out of the read entirely.
/// The decision route is the unchanged one (the admin's card path).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn seat_requests_7108_the_requester_reads_their_own_and_nobody_else_sees_them() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let ws = px.workspace;
    let path_of = |connection: Uuid| {
        format!("/v1/workspaces/{ws}/hosted-agent-connections/{connection}/seat-requests")
    };
    let own = path_of(px.connection);
    let (channel_c, _) = seed_public_channel_6760(&su, ws, "seat-c").await;
    let (channel_d, _) = seed_public_channel_6760(&su, ws, "seat-d").await;
    let (admin_in, admin_in_jwt) = seed_human_2915(&su, &px.fixture, "admin", "Admin In").await;
    let (guest, guest_jwt) = seed_human_2915(&su, &px.fixture, "guest", "Guest").await;
    for channel in [channel_c, channel_d] {
        for member in [px.fixture.human, admin_in, px.teammate, guest] {
            add_member_2915(&su, ws, channel, member).await;
        }
    }
    let rows = |body: &Value| -> Vec<(String, String, bool)> {
        body["seatRequests"]
            .as_array()
            .unwrap_or_else(|| panic!("seatRequests: {body}"))
            .iter()
            .map(|entry| {
                (
                    entry["channelId"].as_str().expect("channelId").to_string(),
                    entry["status"].as_str().expect("status").to_string(),
                    entry["decidedAt"].is_null(),
                )
            })
            .collect()
    };

    // Before any request: an empty list for the owner.
    let (status, empty) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(status, 200, "{empty}");
    assert_eq!(
        empty,
        json!({"connectionId": px.connection, "seatRequests": []})
    );

    // The owner requests C then D: both pending, newest first, nothing decided.
    let mut request_c = String::new();
    for channel in [channel_c, channel_d] {
        let (status, body) = post_json_6760(
            &client,
            &base,
            &px.owner_jwt,
            &own,
            json!({"channelId": channel}),
        )
        .await;
        assert_eq!(status, 201, "{body}");
        if channel == channel_c {
            request_c = body["seatRequestId"].as_str().expect("id").to_string();
        }
    }
    let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(status, 200, "{body}");
    let (c, d) = (channel_c.to_string(), channel_d.to_string());
    let pending = |channel: &str| (channel.to_string(), "pending".to_string(), true);
    assert_eq!(rows(&body), vec![pending(&d), pending(&c)], "{body}");
    // Exactly these five keys per row: no decider, no channel name, nothing else.
    for entry in body["seatRequests"].as_array().expect("seatRequests") {
        let mut keys: Vec<&str> = entry
            .as_object()
            .expect("row object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "channelId",
                "decidedAt",
                "requestedAt",
                "seatRequestId",
                "status"
            ],
            "{entry}"
        );
        assert!(entry["requestedAt"].is_string(), "{entry}");
    }
    assert_eq!(body["seatRequests"][1]["seatRequestId"], json!(request_c));

    // Another admin in C declines through the unchanged decision route; the next read says so.
    let (status, decided) = post_json_6760(
        &client,
        &base,
        &admin_in_jwt,
        &format!("/v1/workspaces/{ws}/hosted-seat-requests/{request_c}/decision"),
        json!({"approve": false}),
    )
    .await;
    assert_eq!(status, 200, "{decided}");
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(
        rows(&body),
        vec![pending(&d), (c.clone(), "declined".to_string(), false)],
        "{body}"
    );

    // Everyone else gets exactly the answer a connection that does not exist gets.
    let (missing_status, missing_body) =
        get_json_6760(&client, &base, &px.teammate_jwt, &path_of(Uuid::new_v4())).await;
    assert_eq!(missing_status, 404, "{missing_body}");
    for jwt in [&px.teammate_jwt, &admin_in_jwt, &guest_jwt] {
        let (status, body) = get_json_6760(&client, &base, jwt, &own).await;
        assert_eq!((status, &body), (missing_status, &missing_body));
    }
    let (status, body) = get_json_6760(&client, &base, &px.bearer, &own).await;
    assert_eq!(status, 403, "agent credential: {body}");
    assert!(!body.to_string().contains(&c), "{body}");
    let other = seed(&su).await;
    let (status, body) = get_json_6760(&client, &base, &other.human_jwt, &own).await;
    assert_eq!(status, 403, "another workspace: {body}");
    let other_ws = other.workspace;
    let elsewhere = |connection: Uuid| {
        format!("/v1/workspaces/{other_ws}/hosted-agent-connections/{connection}/seat-requests")
    };
    let (status, body) =
        get_json_6760(&client, &base, &other.human_jwt, &elsewhere(px.connection)).await;
    let random = get_json_6760(&client, &base, &other.human_jwt, &elsewhere(Uuid::new_v4())).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!((status, body), random);

    // The owner leaves D: its request is gone from the read; leaving C too, the read is empty.
    for (channel, left) in [
        (channel_d, vec![(c.clone(), "declined".to_string(), false)]),
        (channel_c, vec![]),
    ] {
        sqlx::query(
            "UPDATE membership SET left_at = now() \
              WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
        )
        .bind(ws)
        .bind(channel)
        .bind(px.fixture.human)
        .execute(&su)
        .await
        .expect("owner leaves the channel");
        let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(rows(&body), left, "{body}");
    }
    let (_, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!(body, empty);

    // The owner turned guest no longer stands: the missing-connection answer.
    sqlx::query(
        "UPDATE workspace_membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(ws)
    .bind(px.fixture.human)
    .execute(&su)
    .await
    .expect("owner becomes a guest");
    let (status, body) = get_json_6760(&client, &base, &px.owner_jwt, &own).await;
    assert_eq!((status, &body), (missing_status, &missing_body));
}

// ---- #7206 r1 H1: a teammate's job's picked references stay inside PX5 ① ----

async fn message_id_by_body_7206(su: &PgPool, workspace: Uuid, body: &str) -> Uuid {
    sqlx::query_scalar("SELECT id FROM message WHERE workspace_id=$1 AND body=$2")
        .bind(workspace)
        .bind(body)
        .fetch_one(su)
        .await
        .expect("message by body")
}

async fn count_7206(su: &PgPool, sql: &str, workspace: Uuid, id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(workspace)
        .bind(id)
        .fetch_one(su)
        .await
        .expect("count")
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn px5_7206_a_teammate_jobs_refs_point_only_inside_the_called_channel_the_caller_reads() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app, true).await;
    let client = reqwest::Client::new();
    let (b_note, a_note) = ("B-ONLY-7206-owner-note", "A-7206-shared-note");
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        px.channel_b,
        b_note,
    )
    .await;
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        a_note,
    )
    .await;
    let ask = format!("@{} 정리해 줘", px.handle_name);
    say_2915(
        &client,
        &base,
        &px.teammate_jwt,
        px.workspace,
        px.channel_a,
        &ask,
    )
    .await;
    let (b_note, a_note) = (
        message_id_by_body_7206(&su, px.workspace, b_note).await,
        message_id_by_body_7206(&su, px.workspace, a_note).await,
    );
    let (status, started) = call(&client, &base, &px.bearer, "oort_job_start", json!({})).await;
    assert_eq!(status, 200, "{started}");
    let job = &structured(&started)["job"];
    assert_eq!(job["work"]["invokerRelation"], "teammate", "{started}");
    let handle = job["leaseHandle"].as_str().expect("handle").to_string();
    let trigger = job["work"]["triggerMessageId"]
        .as_str()
        .expect("trigger")
        .to_string();
    let post = |refs: Value, channel: Uuid, root: Option<&str>, handle: &str| {
        let arguments = json!({"channelId": channel, "clientMsgId": Uuid::new_v4(),
            "body": "{{ref:1}} 봐요", "rootId": root, "leaseHandle": handle, "refs": refs});
        call(&client, &base, &px.bearer, "oort_message_post", arguments)
    };
    let refused = || {
        audit_count_6760(
            &su,
            px.workspace,
            "agent.teammate_call.refused",
            "guard",
            "read",
        )
    };
    let before = refused().await;
    let messages_before: i64 = count_7206(
        &su,
        "SELECT count(*) FROM message WHERE workspace_id=$1 AND author_member_id=$2",
        px.workspace,
        px.agent,
    )
    .await;
    let mut shapes = Vec::new();
    for (name, kind, target) in [
        (
            "the owner's message in B (the agent reads it, the caller does not)",
            "message",
            b_note,
        ),
        ("channel B", "channel", px.channel_b),
        ("a message that does not exist", "message", Uuid::new_v4()),
    ] {
        let refs = json!([{"kind": kind, "id": target}]);
        let (_, answer) = post(refs, px.channel_a, Some(&trigger), &handle).await;
        assert_eq!(error_code(&answer), -32602, "{name}: {answer}");
        let mut shape = answer.clone();
        shape.as_object_mut().expect("object").remove("id");
        shapes.push((name, shape));
    }
    for (name, shape) in &shapes {
        assert_eq!(shape, &shapes[0].1, "{name} answers like {}", shapes[0].0);
    }
    assert_eq!(refused().await, before + 3, "each refusal leaves one row");
    let after: i64 = count_7206(
        &su,
        "SELECT count(*) FROM message WHERE workspace_id=$1 AND author_member_id=$2",
        px.workspace,
        px.agent,
    )
    .await;
    assert_eq!(after, messages_before, "no message");
    assert!(!audit_bodies_6760(&su, px.workspace)
        .await
        .contains("B-ONLY-7206"));
    // (positive control) the caller's own channel: the pick lands.
    let refs = json!([{"kind": "message", "id": a_note}]);
    let (status, landed) = post(refs, px.channel_a, Some(&trigger), &handle).await;
    assert_eq!(status, 200, "{landed}");
    let posted =
        Uuid::parse_str(structured(&landed)["messageId"].as_str().expect("id")).expect("uuid");
    let rows = "SELECT count(*) FROM message_ref WHERE workspace_id=$1 AND message_id=$2 AND role='mention'";
    assert_eq!(count_7206(&su, rows, px.workspace, posted).await, 1);
    assert_eq!(refused().await, before + 3);

    // (contrast) the owner's own job still points at B, as before.
    let owner_ask = format!("@{} 주인의 일", px.handle_name);
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        px.channel_b,
        &owner_ask,
    )
    .await;
    let (status, claimed) = call(
        &client,
        &base,
        &px.bearer,
        "oort_jobs_claim",
        json!({"limit": 10}),
    )
    .await;
    assert_eq!(status, 200, "{claimed}");
    let owner_handle = structured(&claimed)["jobs"]
        .as_array()
        .expect("jobs")
        .iter()
        .find(|job| job["work"]["invokerRelation"] == "owner")
        .and_then(|job| job["leaseHandle"].as_str())
        .expect("the owner's job")
        .to_string();
    let refs = json!([{"kind": "message", "id": b_note}]);
    let (status, owner_post) = post(refs, px.channel_b, None, &owner_handle).await;
    assert_eq!(status, 200, "{owner_post}");
    assert_eq!(
        refused().await,
        before + 3,
        "the owner's job leaves no refusal row"
    );

    // #7232 — the narrowing holds in a DM too: the owner's 1:1 with the agent, approved, reads for
    // the owner's job and not for the teammate's.
    let dm = named_channel_5830(
        &su,
        px.workspace,
        "dm",
        "dm-7232",
        &[px.fixture.human, px.agent],
        false,
    )
    .await;
    sqlx::query("UPDATE hosted_agent_connection SET approved_channel_ids = approved_channel_ids || $3 WHERE workspace_id=$1 AND id=$2")
        .bind(px.workspace)
        .bind(px.connection)
        .bind(vec![dm])
        .execute(&su)
        .await
        .expect("approve the DM");
    say_2915(
        &client,
        &base,
        &px.owner_jwt,
        px.workspace,
        dm,
        "DM-ONLY-7232-note",
    )
    .await;
    let dm_note = message_id_by_body_7206(&su, px.workspace, "DM-ONLY-7232-note").await;
    let refs = json!([{"kind": "message", "id": dm_note}]);
    let (status, owner_dm) = post(refs.clone(), px.channel_b, None, &owner_handle).await;
    assert_eq!(status, 200, "the owner's job reads the DM: {owner_dm}");
    let same_answer = |answer: Value, name: &str| {
        let mut shape = answer;
        shape.as_object_mut().expect("object").remove("id");
        assert_eq!(shape, shapes[0].1, "{name} answers like {}", shapes[0].0);
    };
    let (_, answer) = post(refs, px.channel_a, Some(&trigger), &handle).await;
    same_answer(answer, "the owner's DM");
    assert_eq!(refused().await, before + 4);
    // ...and once the caller has left channel A, nothing in it is theirs to point at (②).
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(px.workspace)
        .bind(px.channel_a)
        .bind(px.teammate)
        .execute(&su)
        .await
        .expect("the caller leaves");
    let refs = json!([{"kind": "message", "id": a_note}]);
    let (_, answer) = post(refs, px.channel_a, Some(&trigger), &handle).await;
    same_answer(answer, "after the caller left");
    assert_eq!(refused().await, before + 5);
    assert!(!audit_bodies_6760(&su, px.workspace)
        .await
        .contains("DM-ONLY-7232"));
}

// ---------------------------------------------------------------------------------------------
// ADR-0241 D6 (#8175) — the owner keeps away from whoever calls
// ---------------------------------------------------------------------------------------------

async fn block_8175(client: &reqwest::Client, base: &str, px: &Px, who: Uuid) {
    let status = client
        .put(format!(
            "{base}/v1/workspaces/{}/members/me/blocks/{who}",
            px.workspace
        ))
        .bearer_auth(&px.owner_jwt)
        .send()
        .await
        .expect("block")
        .status();
    assert_eq!(status.as_u16(), 200);
}

/// The jobs, the requests that wait for the owner, the rows of the agent's inbox, its frames, and the lines of its rooms that
/// no person wrote.
async fn made_8175(su: &PgPool, px: &Px) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT ARRAY[(SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND agent_member_id=$2), \
                      (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND partition_key=$2), \
                      (SELECT count(*) FROM hosted_teammate_forward WHERE workspace_id=$1), \
                      (SELECT count(*) FROM inbox_item WHERE workspace_id=$1 AND member_id=$2), \
                      (SELECT count(*) FROM message m JOIN member w ON w.id=m.author_member_id \
                        WHERE m.workspace_id=$1 AND (m.type='system' OR w.kind='agent'))]",
    )
    .bind(px.workspace)
    .bind(px.agent)
    .fetch_one(su)
    .await
    .expect("what was made")
}

/// The `agent.teammate_call` rows: outcome and value.
async fn calls_8175(su: &PgPool, px: &Px) -> Vec<(String, Option<String>)> {
    sqlx::query_as(
        "SELECT detail->>'outcome', detail->>'value' FROM audit_log \
          WHERE workspace_id=$1 AND action='agent.teammate_call' ORDER BY id",
    )
    .bind(px.workspace)
    .fetch_all(su)
    .await
    .expect("teammate-call rows")
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn whoever_the_owner_blocked_calls_their_connection_for_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let px = seed_px_6760(&su).await;
    let base = start_server(app.clone(), true).await;
    let client = reqwest::Client::new();
    let (ws, channel, agent) = (px.workspace, px.channel_a, px.agent);
    let (_, other_jwt) = {
        let (other, jwt) = seed_human_2915(&su, &px.fixture, "member", "Other").await;
        add_member_2915(&su, ws, channel, other).await;
        (other, jwt)
    };
    let root = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let line = momo_messaging::NewMessage::text(channel, agent, "끝났어요".to_string());
            Ok(momo_messaging::send_message_in_tx(conn, ws, line)
                .await?
                .message
                .id)
        })
    })
    .await
    .expect("the agent opens the thread");
    let say = |jwt: &str, body: String, root: Option<Uuid>| {
        let (client, base, jwt) = (client.clone(), base.clone(), jwt.to_string());
        async move {
            let path = format!("/v1/workspaces/{ws}/channels/{channel}/messages");
            let line = json!({"clientMsgId": Uuid::new_v4(), "body": body, "rootId": root});
            let (status, body) = post_json_6760(&client, &base, &jwt, &path, line).await;
            assert_eq!(status, 201, "{body}");
        }
    };
    let call = format!("@{} {ASK_A}", px.handle_name);
    let reads = || async {
        let mut read = Vec::new();
        for (jwt, path) in [
            (
                &px.teammate_jwt,
                format!("channels/{channel}/teammate-calls"),
            ),
            (&other_jwt, format!("channels/{channel}/teammate-calls")),
            (&px.owner_jwt, format!("channels/{channel}/teammate-calls")),
            (
                &px.owner_jwt,
                format!("hosted-agent-connections/{}", px.connection),
            ),
            (&px.owner_jwt, "hosted-agent-connections".to_string()),
            (&px.teammate_jwt, "members".to_string()),
            (&px.teammate_jwt, "roster".to_string()),
        ] {
            let path = format!("/v1/workspaces/{ws}/{path}");
            let (status, body) = get_json_6760(&client, &base, jwt, &path).await;
            read.push((path, status, body));
        }
        read
    };

    // Before: they call it, and one call waits for the owner's yes.
    say(&px.teammate_jwt, call.clone(), None).await;
    assert_eq!(agent_jobs_6760(&su, &px).await, 1);
    assert_eq!(
        put_value_6976(&client, &base, &px, channel, "confirm_first").await,
        200
    );
    say(&px.teammate_jwt, call.clone(), None).await;
    let waits: Uuid = sqlx::query_scalar(
        "SELECT id FROM hosted_teammate_forward WHERE workspace_id=$1 AND status='pending'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("one request waits");
    let seen = reads().await;
    assert_eq!(seen[0].2["agents"][0]["canCall"], json!(true), "{seen:?}");
    block_8175(&client, &base, &px, px.teammate).await;
    assert_eq!(reads().await, seen, "nothing that is read says so");

    // By a call or by a reply, whatever the owner lets teammates do.
    for value in ["confirm_first", "teammates"] {
        if value == "teammates" {
            assert_eq!(
                put_value_6976(&client, &base, &px, channel, value).await,
                200
            );
        }
        let (made, calls) = (made_8175(&su, &px).await, calls_8175(&su, &px).await.len());
        say(&px.teammate_jwt, call.clone(), None).await;
        assert_eq!(made_8175(&su, &px).await, made, "{value}");
        assert_eq!(
            calls_8175(&su, &px).await[calls..],
            [("closed".to_string(), None)]
        );
        if value == "confirm_first" {
            // What waited goes on.
            let path = format!("/v1/workspaces/{ws}/teammate-forwards/{waits}/decision");
            let yes = json!({"forward": true});
            let (status, body) = post_json_6760(&client, &base, &px.owner_jwt, &path, yes).await;
            assert_eq!(
                (status, &body["status"]),
                (200, &json!("forwarded")),
                "{body}"
            );
        }
    }
    let made = made_8175(&su, &px).await;
    say(&px.teammate_jwt, "이것도요".to_string(), Some(root)).await;
    assert_eq!(made_8175(&su, &px).await, made, "a reply below its line");
    assert_eq!(
        calls_8175(&su, &px).await.last(),
        Some(&("closed".to_string(), None))
    );

    // Somebody else calls it as before.
    let jobs = agent_jobs_6760(&su, &px).await;
    say(&other_jwt, call.clone(), None).await;
    say(&other_jwt, "이것도요".to_string(), Some(root)).await;
    assert_eq!(agent_jobs_6760(&su, &px).await, jobs + 2);

    let (_, claimed) = call_8175(&client, &base, &px).await;
    let callers: Vec<&Value> = claimed["jobs"]
        .as_array()
        .expect("jobs")
        .iter()
        .map(|job| &job["work"]["authorMemberId"])
        .collect();
    let theirs = callers
        .iter()
        .filter(|id| {
            id.as_str()
                .is_some_and(|id| id.eq_ignore_ascii_case(&px.teammate.to_string()))
        })
        .count();
    assert_eq!(
        theirs, 2,
        "the one that waited in line, and the one the owner let through: {claimed}"
    );
    let closed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND error::text LIKE '%teammate_call%'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("ended runs");
    assert_eq!(closed, 0);
}

async fn call_8175(client: &reqwest::Client, base: &str, px: &Px) -> (u16, Value) {
    let (status, claimed) = call(
        client,
        base,
        &px.bearer,
        "oort_jobs_claim",
        json!({"limit": 10}),
    )
    .await;
    assert_eq!(status, 200, "{claimed}");
    (status, structured(&claimed).clone())
}

/// When the call is closed anyway, a block changes nothing: the owner is away, the room is the owner's alone, a guest calls.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_call_that_is_closed_anyway_says_the_same_with_a_block() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    for case in ["the owner's alone", "the owner is away", "a guest"] {
        let mut told = Vec::new();
        for blocked in [false, true] {
            let px = seed_px_6760(&su).await;
            if blocked {
                block_8175(&client, &base, &px, px.teammate).await;
            }
            let change = match case {
                "the owner's alone" => format!("UPDATE hosted_channel_call_policy SET value='owner_only' WHERE agent_member_id='{}'", px.agent),
                "the owner is away" => format!("UPDATE member SET status='suspended' WHERE id='{}'", px.fixture.human),
                _ => format!("UPDATE workspace_membership SET role='guest' WHERE member_id='{}'", px.teammate),
            };
            sqlx::raw_sql(&change).execute(&su).await.expect("close it");
            let path = format!(
                "/v1/workspaces/{}/channels/{}/messages",
                px.workspace, px.channel_a
            );
            let line = json!({"clientMsgId": Uuid::new_v4(), "body": format!("@{} 해 줘", px.handle_name)});
            let (status, mut answer) =
                post_json_6760(&client, &base, &px.teammate_jwt, &path, line).await;
            assert_eq!(status, 201, "{answer}");
            let keys: Vec<String> = answer
                .as_object_mut()
                .expect("a line")
                .keys()
                .cloned()
                .collect();
            let rows: Vec<Value> = sqlx::query_scalar(
                "SELECT jsonb_build_array(action, target_type, detail - 'caller_member_id' - 'channel_id' - 'agent_member_id' \
                          - 'connection_id' - 'message_id' - 'root_id') \
                   FROM audit_log WHERE workspace_id=$1 AND action LIKE 'agent.%' ORDER BY id",
            )
            .bind(px.workspace)
            .fetch_all(&su)
            .await
            .expect("the audit");
            let lines: Vec<Option<String>> = sqlx::query_scalar(
                "SELECT body FROM message WHERE workspace_id=$1 AND author_member_id<>$2 ORDER BY id",
            )
            .bind(px.workspace)
            .bind(px.teammate)
            .fetch_all(&su)
            .await
            .expect("the lines");
            assert_eq!(
                calls_8175(&su, &px).await,
                [("closed".to_string(), None)],
                "{case}"
            );
            told.push((keys, rows, lines, made_8175(&su, &px).await));
        }
        type Told = (Vec<String>, Vec<Value>, Vec<Option<String>>, Vec<i64>);
        let ids = |told: &Told| {
            let text = format!("{told:?}");
            text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
                .filter(|word| Uuid::parse_str(word).is_err() && !word.starts_with("mine-"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(ids(&told[0]), ids(&told[1]), "{case}");
    }
}
