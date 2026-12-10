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

/// A member's own external connection seated in two channels: A is 「팀원도」, B is left at
/// 「주인만」 (no row). The teammate is a non-guest member of A only.
async fn seed_px_6760(su: &PgPool) -> Px {
    let fixture = seed(su).await;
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
            "owner_only_zero"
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
    let base = start_server(app, true).await;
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
    let base = start_server(app, true).await;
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
/// read; back to a member, it answers again (the connection itself is not torn down here).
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
