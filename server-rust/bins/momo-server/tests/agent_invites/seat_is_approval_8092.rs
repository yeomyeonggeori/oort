//! #8092 — ADR-0162 증보 20: one invite may grant everything, and seating an outside agent is the approval of the
//! person who may give one.
//!
//! | test | proves |
//! |---|---|
//! | `everything_is_granted_only_by_its_exact_name` | the maker says all eight or it is the five: every set between is 400 and leaves nothing; an ordinary member makes neither; the database refuses a set between too |
//! | `everything_reads_the_conversation_of_its_seats_and_of_nothing_else` | the arrival line, notice and audit rows say it was everything; the tools are a closed list with `oort_conversation_read`; its own channel's past is read, and an unseated public channel, a private one and other people's direct message give no character; team memory stays shut |
//! | `everything_opens_by_itself_only_the_direct_message_with_who_invited_it` | a card nobody asked for opens the inviter's direct message and no other room; with the workspace's switch off, none |
//! | `everything_still_ends_with_one_hour_one_use_and_one_channel` | the code's hour, the second use before and after entry, the one channel, and a renewal that keeps the set |
//! | `the_administrator_who_seats_it_has_approved_it` | a new public and a new private channel: no card, one job, the channel's past read, one answer, one audit row |
//! | `a_seat_by_somebody_who_could_not_approve_leaves_the_card_to_be_raised` | an ordinary member is refused with nothing written; an administrator outside the channel, or one without a full session, seats it unapproved and the first call raises one card |
//! | `seating_it_again_settles_the_card_that_waited` | the call that waited goes on, the card reads approved, one grant row that says it came from the seat and how far back it reads; a card past approving is stepped over and closed with its call |
//! | `taken_out_before_its_card_is_settled_it_stays_out` | a removal between the seat and its card wins, in a public and a private channel, whether the card can still be approved or not |
//! | `its_approval_ends_with_its_seat` | taken out: off the list, its event subscription ended; back by an outsider → a card, back by an administrator of the channel → approved; a channel that is on the list with no seat under it comes off at the next seat, by a person or by an approved `channel.member.add` |
//! | `two_administrators_at_once_leave_one_approval` | one element, one audit row; the call the first one's yes sent out is left alone by the second |
//! | `what_keeps_one_act_from_widening_a_connection_keeps_a_seat_from_it` | guests, confidential, paused, archived, the fifty, a seat as guest, a closed door, somebody's personal agent: seated as before, approved for nothing |
//! | `a_read_tier_chosen_with_the_seat_is_the_one_that_holds` | `readTier` beside the approval |
//! | `a_call_made_while_the_channel_was_being_approved_raises_no_card` | the call goes on instead of waiting on a card nobody could approve |
//! | `a_deadlock_victim_is_run_once_more` | seating, taking out and calling |
//! | `seating_a_person_says_and_locks_nothing_new` | the answer's keys for a person and for an agent this server runs |

use super::*;

const EIGHT: [&str; 8] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
    "workspace:propose",
    "workspace:initiate",
];

impl World {
    async fn full_invite_by(&self, by: &Person, channel: Uuid) -> Made {
        let handle = format!("f{}", &Uuid::new_v4().simple().to_string()[..12]);
        let body = json!({"displayName": "뮤즈", "handle": handle, "approvedScopes": EIGHT});
        let (status, _, body) = self.create(by, channel, body).await;
        assert_eq!(status, 201, "{body}");
        let invite = &body["invite"];
        assert_eq!(invite["approvedScopes"], json!(EIGHT));
        Made {
            id: uuid(&invite["id"]),
            connection: uuid(&invite["connectionId"]),
            agent: uuid(&invite["agentMemberId"]),
            handle,
            channel,
            code: body["code"].as_str().expect("code").to_string(),
        }
    }

    /// An agent that came in with everything, in the world's first channel.
    async fn full(&self) -> (Made, String) {
        let made = self.full_invite_by(&self.admin, self.channel).await;
        let credential = self.enter(&made).await;
        (made, credential)
    }

    /// A channel an administrator makes through the API, as its first member.
    async fn new_channel(&self, by: &Person, kind: &str) -> Uuid {
        let name = format!("n{}", &Uuid::new_v4().simple().to_string()[..12]);
        let (status, _, body) = self
            .call(
                reqwest::Method::POST,
                &by.token,
                "/channels",
                Some(json!({"kind": kind, "name": name})),
            )
            .await;
        assert!(status == 200 || status == 201, "{status} {body}");
        uuid(&body["channel"]["id"])
    }

    async fn add(&self, by: &Person, channel: Uuid, member: Uuid, more: Value) -> (u16, Value) {
        let mut body = json!({"memberId": member});
        for (key, value) in more.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        let path = format!("/channels/{channel}/members");
        let (status, _, body) = self
            .call(reqwest::Method::POST, &by.token, &path, Some(body))
            .await;
        (status, body)
    }

    /// Seat the agent and return what the answer says about its approval.
    async fn seat_agent(&self, by: &Person, channel: Uuid, made: &Made) -> Value {
        let (status, body) = self.add(by, channel, made.agent, json!({})).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(uuid(&body["membership"]["memberId"]), made.agent);
        assert!(body["membership"].get("leftAtMs").is_none(), "{body}");
        body["hostedApproval"].clone()
    }

    async fn take_out(&self, by: &Person, channel: Uuid, made: &Made) {
        let path = format!("/channels/{channel}/members/{}", made.agent);
        let (status, _, body) = self
            .call(reqwest::Method::DELETE, &by.token, &path, None)
            .await;
        assert_eq!(status, 200, "{body}");
    }

    /// Call the agent in a channel; the message's id.
    async fn ask(&self, by: &Person, channel: Uuid, made: &Made, words: &str) -> Uuid {
        let text = format!("@{} {words}", made.handle);
        let (status, body) = self.say(by, channel, None, &text).await;
        assert_eq!(status, 201, "{body}");
        uuid(&body["id"])
    }

    /// In-place cards of the agent in a channel, by status.
    async fn cards(&self, made: &Made, channel: Uuid, status: &str) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM approval WHERE requested_by = '{}' AND channel_id = '{channel}' \
                AND payload->>'origin' = 'server_in_place' AND status = '{status}'",
            made.agent
        ))
        .await
    }

    /// Jobs written for the agent in a channel.
    async fn jobs(&self, made: &Made, channel: Uuid) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM outbox o JOIN agent_run r ON r.id = (o.payload->>'run_id')::uuid \
              WHERE o.kind = 'agent_job' AND r.agent_member_id = '{}' AND r.channel_id = '{channel}'",
            made.agent
        ))
        .await
    }

    async fn runs(&self, made: &Made, channel: Uuid) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM agent_run WHERE agent_member_id = '{}' AND channel_id = '{channel}'",
            made.agent
        ))
        .await
    }

    /// How many times the connection lists the channel.
    async fn listed(&self, made: &Made, channel: Uuid) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM hosted_agent_connection hc, unnest(hc.approved_channel_ids) c \
              WHERE hc.id = '{}' AND c = '{channel}'",
            made.connection
        ))
        .await
    }

    /// Audit rows of one action about the connection that name this channel.
    async fn said_in_audit(&self, action: &str, made: &Made, channel: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail || jsonb_build_object('actor', actor_member_id, 'subject', subject_member_id) \
               FROM audit_log WHERE action = $1 AND target_id = $2 \
                AND (detail->>'channel_id' = $3::text OR detail->'channel_ids' ? $3::text) ORDER BY id",
        )
        .bind(action)
        .bind(made.connection)
        .bind(channel.to_string())
        .fetch_all(&self.su)
        .await
        .expect("audit rows")
    }

    async fn granted(&self, made: &Made, channel: Uuid) -> Vec<Value> {
        self.said_in_audit("hosted_connection.channels_granted", made, channel)
            .await
    }

    async fn revoked(&self, made: &Made, channel: Uuid) -> Vec<Value> {
        self.said_in_audit("hosted_connection.channels_revoked", made, channel)
            .await
    }

    /// `oort_conversation_read` of a channel: the HTTP status and every character of the answer.
    async fn read(&self, credential: &str, channel: Uuid) -> (u16, String) {
        let tool = ("oort_conversation_read", json!({"channelId": channel}));
        let (status, _, body) = self.port(credential, "tools/call", Some(tool)).await;
        (status, body.to_string())
    }

    /// The agent's tools, sorted.
    async fn tools(&self, credential: &str) -> Vec<String> {
        let (_, _, listed) = self.port(credential, "tools/list", None).await;
        let mut tools: Vec<String> = listed["result"]["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .map(|tool| tool["name"].as_str().expect("name").to_string())
            .collect();
        tools.sort_unstable();
        tools
    }

    async fn sql(&self, sql: &str) {
        run(&self.su, sql).await;
    }

    async fn decide(&self, by: &Person, approval: Uuid) -> (u16, Value) {
        let (status, _, body) = self
            .call(
                reqwest::Method::POST,
                &by.token,
                &format!("/approvals/{approval}/decision"),
                Some(json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()})),
            )
            .await;
        (status, body)
    }

    /// The person becomes a guest and leaves every channel: a card their call raised can be approved no more.
    async fn guest_and_gone(&self, person: &Person) {
        self.sql(&format!(
            "UPDATE workspace_membership SET role = 'guest' WHERE member_id = '{0}'; \
             UPDATE membership SET left_at = now() WHERE member_id = '{0}';",
            person.id
        ))
        .await;
    }

    /// The waiting in-place card of a channel.
    async fn card(&self, channel: Uuid) -> Uuid {
        let id = self
            .text(&format!(
                "SELECT id::text FROM approval WHERE channel_id = '{channel}' AND status = 'pending' \
                    AND payload->>'origin' = 'server_in_place'"
            ))
            .await
            .expect("a waiting card");
        Uuid::parse_str(&id).expect("uuid")
    }

    /// An agent this server runs itself, of a kind the workspace's memory default reaches.
    async fn managed_agent(&self) -> Uuid {
        let (ws, id) = (self.ws, Uuid::new_v4());
        self.sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'agent', '서버 에이전트', 'm{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, classification, \
                                classification_status, classification_source, classified_at) \
               VALUES ('{id}', '{ws}', 'hermes-agent', 'https://cohosted-agent.invalid/v1', '{owner}', 'team', \
                       'classified', 'team_registration', now()); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{id}', '{ws}', '{owner}', false);",
            h = &id.simple().to_string()[..12],
            owner = self.admin.id,
        ))
        .await;
        id
    }

    async fn reads_memory(&self, agent: Uuid) -> bool {
        let ws = self.ws;
        momo_db::with_tenant_tx(&momo_app_pool().await, ws, move |conn| {
            Box::pin(async move {
                momo_agent::can_agent_read_team_memory_in_tx(conn, ws, agent, true).await
            })
        })
        .await
        .expect("the memory verdict")
    }

    /// The same workspace behind a server with other switches.
    async fn behind(&self, delivery: bool, tune: impl FnOnce(AppState) -> AppState) -> World {
        let state = tune(state(momo_app_pool().await, unlimited(), true, delivery));
        World {
            su: self.su.clone(),
            http: self.http.clone(),
            base: self.also(state).await,
            ws: self.ws,
            admin: Person {
                id: self.admin.id,
                token: self.admin.token.clone(),
            },
            channel: self.channel,
        }
    }
}

/// `hostedApproval` of a seat that approved the channel, and of one that did not.
fn yes(tier: &str) -> Value {
    json!({"approved": true, "effectiveReadTier": tier})
}

fn no(reason: &str) -> Value {
    json!({"approved": false, "reason": reason})
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everything_is_granted_only_by_its_exact_name() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let rows = format!(
        "SELECT (SELECT count(*) FROM agent_invite WHERE workspace_id = '{ws}') \
              + (SELECT count(*) FROM hosted_agent_connection WHERE workspace_id = '{ws}')",
        ws = w.ws
    );
    let ask = |scopes: Value| {
        json!({"displayName": "뮤즈", "handle": format!("x{}", &Uuid::new_v4().simple().to_string()[..10]),
               "approvedScopes": scopes})
    };

    let mut refused = vec![json!([])];
    for at in 0..EIGHT.len() {
        let mut fewer = EIGHT.to_vec();
        fewer.remove(at);
        refused.push(json!(fewer));
        let mut twice = EIGHT.to_vec();
        twice[at] = EIGHT[(at + 1) % EIGHT.len()];
        refused.push(json!(twice));
    }
    for more in ["messages:read", "workspace:propose", "workspace:initiate"] {
        refused.push(json!([&FIVE[..], &[more]].concat()));
    }
    refused.push(json!([&EIGHT[..], &["admin:everything"]].concat()));
    for scopes in refused {
        let (status, _, body) = w.create(&w.admin, w.channel, ask(scopes.clone())).await;
        assert_eq!(
            (status, &body["error"]["code"]),
            (400, &json!("agent_invite_scope_not_open")),
            "{scopes}"
        );
    }
    let (status, _, body) = w.create(&member, w.channel, ask(json!(EIGHT))).await;
    assert_eq!((status, &body["error"]["code"]), (403, &json!("forbidden")));
    assert_eq!(w.count(&rows).await, 0, "a refusal leaves nothing");

    // Said in another order it is the same set, kept in the one order.
    let mut reversed = EIGHT.to_vec();
    reversed.reverse();
    let (status, _, body) = w.create(&w.admin, w.channel, ask(json!(reversed))).await;
    assert_eq!(
        (status, &body["invite"]["approvedScopes"]),
        (201, &json!(EIGHT))
    );

    // The database holds the same two sets: no path stores one between them.
    let made = w.full_invite_by(&w.admin, w.channel).await;
    let between = sqlx::raw_sql(&format!(
        "BEGIN; SET LOCAL session_replication_role = replica; \
         UPDATE agent_invite SET approved_scopes = array_remove(approved_scopes, 'workspace:initiate') \
          WHERE id = '{}'; COMMIT;",
        made.id
    ))
    .execute(&w.su)
    .await
    .expect_err("a set between the two");
    assert!(
        between.to_string().contains("agent_invite_scopes_ck"),
        "{between}"
    );
}

/// ① ④. What it can do, what is said about it, and where its reading ends.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everything_reads_the_conversation_of_its_seats_and_of_nothing_else() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let other = w.person("member").await;
    // The same words everywhere it is not seated, and other ones where it will be.
    let here = "초대하기 전에 나눈 이야기";
    let elsewhere = "앉지 않은 곳의 이야기";
    assert_eq!(w.say(&w.admin, w.channel, None, here).await.0, 201);
    let mut unseated = Vec::new();
    for (kind, listed) in [
        ("public", true),
        ("public", false),
        ("private", false),
        ("dm", false),
    ] {
        let channel = seed_channel(&w.su, w.ws, kind, listed).await;
        for person in [w.admin.id, other.id] {
            seat(&w.su, w.ws, channel, person, "member").await;
        }
        assert_eq!(w.say(&w.admin, channel, None, elsewhere).await.0, 201);
        unseated.push(channel);
    }

    let made = w.full_invite_by(&w.admin, w.channel).await;
    assert_eq!(
        w.detail("hosted_agent.invite.created", made.id).await["approved_scopes"],
        json!(EIGHT)
    );
    let credential = w.enter(&made).await;
    assert_eq!(
        w.text(&format!(
            "SELECT array_to_string(hc.approved_scopes, ' ') || '|' || array_to_string(t.scopes, ' ') \
               FROM hosted_agent_connection hc JOIN token t ON t.id = hc.active_token_id WHERE hc.id = '{}'",
            made.connection
        ))
        .await,
        Some(format!("{0}|{0}", EIGHT.join(" ")))
    );

    // Said where it is said for the five, in words that are true of this one.
    let entered = w.detail("hosted_agent.invite.entered", made.id).await;
    assert_eq!(entered["approved_scopes"], json!(EIGHT));
    let line = w
        .text(&format!(
            "SELECT body || '|' || (props->>'invite_grant') FROM message WHERE client_msg_id = '{}'",
            made.id
        ))
        .await;
    assert_eq!(
        line.as_deref(),
        Some("「뮤즈」 에이전트가 전 권한 초대를 받고 들어왔어요.|full")
    );
    assert_eq!(
        w.text(&format!(
            "SELECT string_agg(summary_line, '|') FROM agent_owner_notification WHERE agent_member_id = '{}'",
            made.agent
        ))
        .await
        .as_deref(),
        Some("「뮤즈」 에이전트가 전 권한 초대를 받고 들어왔어요")
    );

    assert_eq!(
        w.tools(&credential).await,
        [
            "oort_action_claim_secret",
            "oort_action_initiate",
            "oort_action_propose",
            "oort_card_suggest",
            "oort_conversation_read",
            "oort_expression_assemble",
            "oort_inbox_read",
            "oort_job_release",
            "oort_job_renew",
            "oort_job_start",
            "oort_jobs_claim",
            "oort_message_post",
            "oort_ping",
            "oort_run_complete",
            "oort_run_event",
        ],
        "a new tool these eight permissions open is decided for invites before it ships"
    );
    let (status, text) = w.read(&credential, w.channel).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains(here), "{text}");

    // Called in a channel it is not in, nothing goes out (in a direct message the two people are asked
    // whether it may come in, ADR-0217); and no road of its own reaches one.
    for channel in &unseated {
        assert_eq!(
            w.say(
                &w.admin,
                *channel,
                None,
                &format!("@{} {elsewhere}", made.handle)
            )
            .await
            .0,
            201
        );
        assert_eq!(w.jobs(&made, *channel).await, 0);
        assert_eq!(w.cards(&made, *channel, "pending").await, 0);
        let (_, text) = w.read(&credential, *channel).await;
        assert!(!text.contains(elsewhere), "{text}");
        assert!(text.contains("error"), "{text}");
    }
    for name in ["oort_inbox_read", "oort_jobs_claim"] {
        let text = w.tool(&credential, name, json!({})).await.to_string();
        assert!(!text.contains(elsewhere), "{name}: {text}");
    }

    // The team's memory is another permission. A workspace that lets its own agents read it by default
    // still does not let this one.
    let managed = w.managed_agent().await;
    w.sql(&format!(
        "INSERT INTO workspace_agent_memory_default (workspace_id, default_on, set_by_member_id, set_place) \
           VALUES ('{}', true, '{}', 'settings')",
        w.ws, w.admin.id
    ))
    .await;
    assert!(w.reads_memory(managed).await, "the default is on");
    assert!(!w.reads_memory(made.agent).await);
}

/// The one room it may open by itself is the direct message with the person who invited it, by standing a card there
/// (ADR-0186 v5 U-c). A workspace may switch that off, and what it reads there is what is written in that room.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everything_opens_by_itself_only_the_direct_message_with_who_invited_it() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let other = w.person("admin").await;
    seat(&w.su, w.ws, w.channel, other.id, "member").await;
    let (made, credential) = w.full().await;
    // Its direct messages, each with whoever else is in it.
    let rooms = format!(
        "SELECT string_agg(c.id::text || ' ' || o.member_id::text, ',') FROM membership me \
           JOIN channel c ON c.id = me.channel_id AND c.kind = 'dm' \
           JOIN membership o ON o.channel_id = c.id AND o.member_id <> me.member_id AND o.left_at IS NULL \
          WHERE me.member_id = '{}' AND me.left_at IS NULL",
        made.agent
    );
    let offers = |on: bool| {
        format!(
            "UPDATE workspace SET settings = settings || jsonb_build_object('agent_initiative', {on}) \
              WHERE id = '{}'",
            w.ws
        )
    };
    let card = || {
        json!({
            "clientRequestId": Uuid::new_v4(),
            "actionId": "channel.create",
            "args": {"name": "nobody-asked", "kind": "private", "addProposer": true},
        })
    };

    w.sql(&offers(false)).await;
    let refused = Some(("oort_action_initiate", card()));
    let (_, _, answer) = w.port(&credential, "tools/call", refused).await;
    assert!(find(&answer, "approvalId").is_none(), "{answer}");
    assert_eq!(w.text(&rooms).await, None, "switched off, it opens nothing");

    w.sql(&offers(true)).await;
    let answer = w.tool(&credential, "oort_action_initiate", card()).await;
    assert!(find(&answer, "approvalId").is_some(), "{answer}");
    let opened = w.text(&rooms).await.expect("one direct message");
    let (room, with) = opened.split_once(' ').expect("a room and a person");
    assert_eq!(with, w.admin.id.to_string(), "the inviter, and nobody else");
    let room = Uuid::parse_str(room).expect("uuid");
    let words = "둘이 나눈 이야기";
    assert_eq!(w.say(&w.admin, room, None, words).await.0, 201);
    let (_, text) = w.read(&credential, room).await;
    assert!(text.contains(words), "{text}");
    assert_eq!(
        (w.seats(&made).await, w.approved(&made).await),
        (2, 1),
        "the channel it came in by and that room; no other channel is approved"
    );
}

/// The invite's own limits do not depend on the set it carries.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everything_still_ends_with_one_hour_one_use_and_one_channel() {
    let _guard = test_lock().await;
    let w = World::boot().await;

    let made = w.full_invite_by(&w.admin, w.channel).await;
    assert_eq!(
        w.count(&format!(
            "SELECT EXTRACT(EPOCH FROM expires_at - created_at)::bigint FROM agent_invite WHERE id = '{}'",
            made.id
        ))
        .await,
        3600
    );
    w.age(&made, "61 minutes").await;
    assert_eq!(w.redeem(&made).await.0, 404);

    // A renewal carries what its maker chose, and the set still opens one channel.
    let path = format!("/agent-invites/{}/renew", made.id);
    let (status, _, body) = w.post(&w.admin.token, &path).await;
    assert_eq!(
        (status, &body["invite"]["approvedScopes"]),
        (201, &json!(EIGHT))
    );
    w.assert_shut(&made, "expired").await;
    let renewed = Made {
        id: uuid(&body["invite"]["id"]),
        code: body["code"].as_str().unwrap().to_string(),
        ..made
    };
    w.enter(&renewed).await;
    assert_eq!(
        (w.seats(&renewed).await, w.approved(&renewed).await),
        (1, 1)
    );
    // Used again after it came in: the people who should know are told, and told which kind it was.
    assert_eq!(w.redeem(&renewed).await.0, 404);
    assert_eq!(
        w.text(&format!(
            "SELECT string_agg(summary_line, '|') FROM agent_owner_notification \
              WHERE agent_member_id = '{}' AND action = 'invite_reused' AND recipient_member_id = '{}'",
            renewed.agent, w.admin.id
        ))
        .await
        .as_deref(),
        Some("「뮤즈」 에이전트의 전 권한 초대가 두 번 쓰였어요")
    );

    // Used twice before it came in: nobody comes in.
    let made = w.full_invite_by(&w.admin, w.channel).await;
    let credential = w.credential(&made).await;
    assert_eq!(w.redeem(&made).await.0, 404);
    assert_eq!(w.connect(&credential).await.0, 401);
    w.assert_shut(&made, "closed(reused_before_entry)").await;
}

/// ②. An administrator makes a channel, puts the agent in, and it can be called.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_administrator_who_seats_it_has_approved_it() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    let (made, credential) = w.full().await;
    for (by, kind) in [(&w.admin, "public"), (&owner, "private")] {
        let channel = w.new_channel(by, kind).await;
        let before = format!("{kind} 채널에서 앉히기 전에 한 이야기");
        assert_eq!(w.say(by, channel, None, &before).await.0, 201);

        assert_eq!(
            w.seat_agent(by, channel, &made).await,
            yes("history"),
            "{kind}"
        );
        assert_eq!(w.listed(&made, channel).await, 1);
        let rows = w.granted(&made, channel).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let already = w.approved(&made).await;
        assert_eq!(
            rows[0],
            json!({
                "schema": "momo.hosted_connection.channels_granted.v1",
                "connection_id": made.connection,
                "channel_id": channel,
                "via": "admin_seat",
                "approved_count_before": already - 1,
                "approved_count_after": already,
                "effective_read_tier": "history",
                "actor": by.id,
                "subject": made.agent,
            })
        );
        // The person's yes is the approval; it stores no read tier of its own.
        assert_eq!(
            w.count(&format!(
                "SELECT count(*) FROM agent_channel_read_grant WHERE agent_member_id = '{}'",
                made.agent
            ))
            .await,
            0
        );

        w.ask(by, channel, &made, "위 대화 보고 골라 줘").await;
        assert_eq!(
            (
                w.cards(&made, channel, "pending").await,
                w.runs(&made, channel).await,
                w.jobs(&made, channel).await
            ),
            (0, 1, 1),
            "{kind}: no card, and the call goes out"
        );
        let claim = w.tool(&credential, "oort_jobs_claim", json!({})).await;
        let handle = find(&claim, "leaseHandle").expect("a lease");
        let (_, text) = w.read(&credential, channel).await;
        assert!(text.contains(&before), "{text}");
        let done = w
            .tool(
                &credential,
                "oort_run_complete",
                json!({"leaseHandle": handle, "status": "succeeded", "body": "첫 번째가 좋아요"}),
            )
            .await;
        assert!(done.get("error").is_none(), "{done}");
        assert_eq!(
            w.count(&format!(
                "SELECT count(*) FROM message WHERE author_member_id = '{}' AND channel_id = '{channel}' \
                    AND body = '첫 번째가 좋아요'",
                made.agent
            ))
            .await,
            1
        );

        // Seated and approved already: the same answer, and nothing more is written.
        assert_eq!(w.seat_agent(by, channel, &made).await, yes("history"));
        assert_eq!(w.listed(&made, channel).await, 1);
        assert_eq!(w.granted(&made, channel).await.len(), 1);
    }

    // What it may not read, its seat does not make readable: an agent of the five.
    let made = w.invite().await;
    w.enter(&made).await;
    let channel = w.new_channel(&w.admin, "public").await;
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("none"));
    w.ask(&w.admin, channel, &made, "들려요?").await;
    assert_eq!(
        (
            w.cards(&made, channel, "pending").await,
            w.jobs(&made, channel).await
        ),
        (0, 1)
    );
}

/// ③. The seat is a yes only from somebody who could give one there.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_seat_by_somebody_who_could_not_approve_leaves_the_card_to_be_raised() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, _) = w.full().await;
    let member = w.person("member").await;
    let outside = w.person("admin").await;
    let channel = w.new_channel(&w.admin, "public").await;
    seat(&w.su, w.ws, channel, member.id, "admin").await;

    // An ordinary member of the workspace seats nobody, whatever they are in the channel.
    let (status, body) = w.add(&member, channel, made.agent, json!({})).await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(w.seats(&made).await, 1, "only the channel it came in by");
    assert_eq!(w.listed(&made, channel).await, 0);

    // An administrator who is not in the channel could not press the card there either.
    assert_eq!(
        w.seat_agent(&outside, channel, &made).await,
        no("approver_not_eligible")
    );
    assert_eq!(
        (w.seats(&made).await, w.listed(&made, channel).await),
        (2, 0)
    );

    // Nor is a session that is not a person's full one enough.
    let elsewhere = w.new_channel(&w.admin, "public").await;
    let narrow = momo_server::routes::channels::add_member(
        axum::extract::State(state(momo_app_pool().await, unlimited(), true, true)),
        axum::Extension(momo_auth::Principal {
            workspace_id: w.ws,
            member_id: w.admin.id,
            token_id: None,
            kind: momo_auth::PrincipalKind::Human,
            scopes: Vec::new(),
        }),
        None,
        axum::extract::Path((w.ws.to_string(), elsewhere.to_string())),
        axum::Json(momo_server::dto::AddChannelMemberRequest {
            member_id: made.agent,
            role: None,
            read_tier: None,
        }),
    )
    .await
    .expect("seated");
    assert_eq!(
        serde_json::to_value(&narrow.0).unwrap()["hostedApproval"],
        no("approver_not_eligible")
    );

    for channel in [channel, elsewhere] {
        assert!(w.granted(&made, channel).await.is_empty());
        w.ask(&w.admin, channel, &made, "들려요?").await;
        assert_eq!(
            (
                w.cards(&made, channel, "pending").await,
                w.jobs(&made, channel).await
            ),
            (1, 0),
            "the first call asks, and nothing has gone out"
        );
    }
}

/// The card and the seat ask for the same yes, so either one answers the other.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn seating_it_again_settles_the_card_that_waited() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, credential) = w.full().await;
    let outside = w.person("admin").await;

    let channel = w.new_channel(&w.admin, "private").await;
    w.seat_agent(&outside, channel, &made).await;
    w.ask(&w.admin, channel, &made, "기다리던 부름").await;
    let card = w.card(channel).await;
    // Somebody who could not press it does not settle it by seating the agent once more.
    assert_eq!(
        w.seat_agent(&outside, channel, &made).await,
        no("approver_not_eligible")
    );
    assert_eq!(w.cards(&made, channel, "pending").await, 1);

    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.listed(&made, channel).await, 1);
    assert_eq!(
        w.text(&format!(
            "SELECT a.status || '|' || a.decided_by || '|' || (m.props->>'status') FROM approval a \
               JOIN message m ON m.id = a.request_message_id WHERE a.id = '{card}'"
        ))
        .await,
        Some(format!("approved|{}|approved", w.admin.id)),
        "the card says who and what"
    );
    let rows = w.granted(&made, channel).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(
        (&rows[0]["via"], &rows[0]["approval_id"], &rows[0]["actor"]),
        (&json!("admin_seat"), &json!(card), &json!(w.admin.id))
    );
    assert_eq!(rows[0]["effective_read_tier"], json!("history"));
    assert_eq!(
        (w.runs(&made, channel).await, w.jobs(&made, channel).await),
        (1, 1),
        "the call that waited goes on, once"
    );
    let claim = w.tool(&credential, "oort_jobs_claim", json!({})).await;
    assert!(claim.to_string().contains("기다리던 부름"), "{claim}");
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.granted(&made, channel).await.len(), 1);

    // A card nobody can approve any more (its caller has become a guest) does not hold the seat's yes back.
    let caller = w.person("member").await;
    let channel = w.new_channel(&w.admin, "public").await;
    seat(&w.su, w.ws, channel, caller.id, "member").await;
    w.seat_agent(&outside, channel, &made).await;
    w.ask(&caller, channel, &made, "게스트가 될 사람의 부름")
        .await;
    let card = w.card(channel).await;
    w.guest_and_gone(&caller).await;
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.listed(&made, channel).await, 1);
    assert_eq!(w.granted(&made, channel).await.len(), 1);
    assert_eq!(
        w.jobs(&made, channel).await,
        0,
        "what could not go out does not go out"
    );
    // Nothing is left for it to ask, so it is closed with the call that waited on it.
    assert_eq!(
        w.text(&format!(
            "SELECT a.status || '|' || (m.props->>'status') || '|' || r.status || '|' || (r.error->>'code') \
               FROM approval a JOIN message m ON m.id = a.request_message_id \
               JOIN agent_run r ON r.id = a.run_id WHERE a.id = '{card}'"
        ))
        .await
        .as_deref(),
        Some("cancelled|cancelled|cancelled|channel_grant_stepped_over")
    );
    let (status, body) = w.decide(&w.admin, card).await;
    assert_eq!((status, &body["status"]), (200, &json!("cancelled")));
    assert_eq!(w.granted(&made, channel).await.len(), 1);
    w.ask(&w.admin, channel, &made, "이제 들려요?").await;
    assert_eq!(w.jobs(&made, channel).await, 1);
}

/// Somebody takes the agent out after it was seated again and before the card that waited there is settled: it
/// stays out, though approving a card seats an agent in a public channel.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn taken_out_before_its_card_is_settled_it_stays_out() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, _) = w.full().await;
    let outside = w.person("admin").await;
    for (kind, can_be_approved) in [
        ("public", true),
        ("private", true),
        ("public", false),
        ("private", false),
    ] {
        let caller = w.person("member").await;
        let channel = w.new_channel(&w.admin, kind).await;
        seat(&w.su, w.ws, channel, caller.id, "member").await;
        w.seat_agent(&outside, channel, &made).await;
        w.ask(&caller, channel, &made, "여기 있어요?").await;
        let card = w.card(channel).await;
        if !can_be_approved {
            w.guest_and_gone(&caller).await;
        }

        // Hold the card: the seat commits and waits to settle it.
        let mut deciding = w.su.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM approval WHERE id = $1 FOR UPDATE")
            .bind(card)
            .execute(&mut *deciding)
            .await
            .unwrap();
        let taken_out = async {
            until_waiting(&w.su, "FROM approval a").await;
            w.take_out(&outside, channel, &made).await;
            deciding.commit().await.unwrap();
        };
        let (said, ()) = tokio::join!(w.seat_agent(&w.admin, channel, &made), taken_out);
        let case = format!("{kind}, the card can be approved: {can_be_approved}");
        assert_eq!(said, no("approval_pending"), "{case}");
        let seated = w
            .count(&format!(
                "SELECT count(*) FROM membership WHERE member_id = '{}' AND channel_id = '{channel}' \
                    AND left_at IS NULL",
                made.agent
            ))
            .await;
        assert_eq!((seated, w.listed(&made, channel).await), (0, 0), "{case}");
        assert!(w.granted(&made, channel).await.is_empty(), "{case}");
        assert_eq!(
            (
                w.cards(&made, channel, "pending").await,
                w.jobs(&made, channel).await
            ),
            (1, 0),
            "{case}: the card waits as it did"
        );
    }
}

/// ⑤. An approval lasts as long as the seat it was for.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn its_approval_ends_with_its_seat() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, credential) = w.full().await;
    let outside = w.person("admin").await;
    let channel = w.new_channel(&w.admin, "public").await;
    let words = "내보내기 전에 나눈 이야기";
    assert_eq!(w.say(&w.admin, channel, None, words).await.0, 201);
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));

    // Its event subscription ends with any approval that is taken back (migration 222), as it does when a
    // person narrows a connection any other way.
    let subscribed = format!(
        "SELECT count(*) FROM agent_port_event_subscription WHERE connection_id = '{}'",
        made.connection
    );
    w.sql(&format!(
        "INSERT INTO agent_port_event_subscription (workspace_id, connection_id, subscription_id, callback_url, \
             callback_host, secret_sealed, expires_at) \
           VALUES ('{}', '{}', 'sub_{}', 'https://hook.example/events', 'hook.example', decode(repeat('00', 32), 'hex'), \
                   now() + interval '1 day')",
        w.ws,
        made.connection,
        Uuid::new_v4().simple()
    ))
    .await;
    assert_eq!(w.count(&subscribed).await, 1);

    w.take_out(&w.admin, channel, &made).await;
    assert_eq!(
        (w.seats(&made).await, w.listed(&made, channel).await),
        (1, 0)
    );
    assert_eq!(w.listed(&made, w.channel).await, 1, "the other seat stands");
    assert_eq!(w.count(&subscribed).await, 0);
    assert_eq!(
        w.revoked(&made, channel).await,
        [json!({
            "schema": "momo.hosted_connection.channels_revoked.v1",
            "connection_id": made.connection,
            "channel_id": channel,
            "via": "channel_member_removed",
            "actor": w.admin.id,
            "subject": made.agent,
        })]
    );
    let (_, text) = w.read(&credential, channel).await;
    assert!(!text.contains(words), "{text}");

    // Back by somebody who could not approve: seated, and asked for again.
    assert_eq!(
        w.seat_agent(&outside, channel, &made).await,
        no("approver_not_eligible")
    );
    assert_eq!(w.listed(&made, channel).await, 0);
    let (_, text) = w.read(&credential, channel).await;
    assert!(!text.contains(words), "{text}");
    w.ask(&w.admin, channel, &made, "돌아왔어요?").await;
    assert_eq!(
        (
            w.cards(&made, channel, "pending").await,
            w.jobs(&made, channel).await
        ),
        (1, 0)
    );

    // Out and back by an administrator of the channel: a new yes, and a new row that says so.
    w.take_out(&w.admin, channel, &made).await;
    assert_eq!(
        w.revoked(&made, channel).await.len(),
        1,
        "nothing to take back twice"
    );
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.granted(&made, channel).await.len(), 2);
    let (_, text) = w.read(&credential, channel).await;
    assert!(text.contains(words), "{text}");

    // A channel on the list with no seat under it, written here by hand: it comes off at the next seat…
    let unseat = format!(
        "UPDATE membership SET left_at = now() WHERE member_id = '{}' AND channel_id = '{channel}'",
        made.agent
    );
    w.sql(&unseat).await;
    assert_eq!(w.listed(&made, channel).await, 1);
    assert_eq!(
        w.seat_agent(&outside, channel, &made).await,
        no("approver_not_eligible")
    );
    assert_eq!(w.listed(&made, channel).await, 0);
    let rows = w.revoked(&made, channel).await;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["via"], json!("seated_without_approval"));

    // …unless that seat is itself a yes…
    w.take_out(&w.admin, channel, &made).await;
    w.seat_agent(&w.admin, channel, &made).await;
    w.sql(&unseat).await;
    let given = w.granted(&made, channel).await.len();
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.listed(&made, channel).await, 1);
    assert_eq!(w.granted(&made, channel).await.len(), given + 1);
    assert_eq!(w.revoked(&made, channel).await.len(), 2);

    // …and a card that asks only for a seat is not one.
    w.sql(&unseat).await;
    let (helper, helpers) = w.full().await;
    w.ask(&w.admin, w.channel, &helper, "다시 앉혀 줘").await;
    let claim = w.tool(&helpers, "oort_jobs_claim", json!({})).await;
    let name = w
        .text(&format!("SELECT name FROM channel WHERE id = '{channel}'"))
        .await;
    let proposed = w
        .tool(
            &helpers,
            "oort_action_propose",
            json!({
                "handle": find(&claim, "leaseHandle").expect("a lease"),
                "actionId": "channel.member.add",
                "args": {"channel": name, "memberHandles": [made.handle]},
            }),
        )
        .await;
    let approval = find(&proposed, "approvalId").unwrap_or_else(|| panic!("{proposed}"));
    let approval = Uuid::parse_str(&approval).expect("uuid");
    let (status, body) = w.decide(&w.admin, approval).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(w.seats(&made).await, 2);
    assert_eq!(w.listed(&made, channel).await, 0);
    assert_eq!(w.revoked(&made, channel).await.len(), 3);
}

/// ⑦. One element and one row, whoever was first.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_administrators_at_once_leave_one_approval() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, _) = w.full().await;
    let second = w.person("admin").await;
    for _ in 0..12 {
        let channel = w.new_channel(&w.admin, "public").await;
        seat(&w.su, w.ws, channel, second.id, "member").await;
        let (one, other) = tokio::join!(
            w.seat_agent(&w.admin, channel, &made),
            w.seat_agent(&second, channel, &made)
        );
        assert_eq!((one, other), (yes("history"), yes("history")));
        assert_eq!(w.listed(&made, channel).await, 1);
        assert_eq!(w.granted(&made, channel).await.len(), 1);
    }

    // Two again, over one waiting card: it is decided once and the call goes out once.
    let outside = w.person("admin").await;
    let channel = w.new_channel(&w.admin, "public").await;
    seat(&w.su, w.ws, channel, second.id, "member").await;
    w.seat_agent(&outside, channel, &made).await;
    w.ask(&w.admin, channel, &made, "하나만요").await;
    let card = w.card(channel).await;
    // Hold it until both have seated the agent and come to decide it.
    let mut deciding = w.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM approval WHERE id = $1 FOR UPDATE")
        .bind(card)
        .execute(&mut *deciding)
        .await
        .unwrap();
    let both_come = async {
        let waiting = "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                          AND query LIKE '%FROM approval a%'";
        for _ in 0..200 {
            if w.count(waiting).await == 2 {
                return deciding.commit().await.unwrap();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the two never came to decide the card");
    };
    let (one, other, ()) = tokio::join!(
        w.seat_agent(&w.admin, channel, &made),
        w.seat_agent(&second, channel, &made),
        both_come
    );
    assert_eq!((one, other), (yes("history"), yes("history")));
    assert_eq!(w.listed(&made, channel).await, 1);
    assert_eq!(w.granted(&made, channel).await.len(), 1);
    assert_eq!(w.jobs(&made, channel).await, 1);
    assert_eq!(
        w.text(&format!(
            "SELECT a.status || '|' || r.status FROM approval a JOIN agent_run r ON r.id = a.run_id \
              WHERE a.id = '{card}'"
        ))
        .await
        .as_deref(),
        Some("approved|queued"),
        "whoever came second finds it decided and leaves its call alone"
    );
}

/// The conditions of 증보 17 stand in front of the seat's yes. The agent is seated as it always was.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_keeps_one_act_from_widening_a_connection_keeps_a_seat_from_it() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, _) = w.full().await;
    let guest = w.person("guest").await;
    let seated_unapproved = |channel| {
        let (w, made) = (&w, &made);
        async move {
            assert_eq!(w.listed(made, channel).await, 0);
            assert!(w.granted(made, channel).await.is_empty());
            assert_eq!(
                w.count(&format!(
                    "SELECT count(*) FROM membership WHERE member_id = '{}' AND channel_id = '{channel}' \
                        AND left_at IS NULL",
                    made.agent
                ))
                .await,
                1
            );
        }
    };

    // A guest in the channel, whichever way they are one.
    let channel = w.new_channel(&w.admin, "public").await;
    seat(&w.su, w.ws, channel, guest.id, "member").await;
    assert_eq!(
        w.seat_agent(&w.admin, channel, &made).await,
        no("channel_not_eligible")
    );
    seated_unapproved(channel).await;
    // The agent itself, seated as one.
    let channel = w.new_channel(&w.admin, "public").await;
    let (status, body) = w
        .add(&w.admin, channel, made.agent, json!({"role": "guest"}))
        .await;
    assert_eq!(
        (status, &body["hostedApproval"]),
        (200, &no("channel_not_eligible"))
    );
    seated_unapproved(channel).await;
    let channel = w.new_channel(&w.admin, "private").await;
    make_confidential(&w, channel).await;
    assert_eq!(
        w.seat_agent(&w.admin, channel, &made).await,
        no("channel_not_eligible")
    );
    seated_unapproved(channel).await;

    // Paused, then not.
    let paused = |on: bool| {
        format!(
            "UPDATE agent_profile SET paused = {on} WHERE agent_member_id = '{}'",
            made.agent
        )
    };
    let channel = w.new_channel(&w.admin, "public").await;
    w.sql(&paused(true)).await;
    assert_eq!(
        w.seat_agent(&w.admin, channel, &made).await,
        no("connection_not_ready")
    );
    seated_unapproved(channel).await;
    w.sql(&paused(false)).await;
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));

    // Archived, then restored.
    let channel = w.new_channel(&w.admin, "public").await;
    let turn = |to: &str| format!("/agents/{}/{to}", made.agent);
    assert_eq!(w.post(&w.admin.token, &turn("archive")).await.0, 200);
    assert_eq!(
        w.seat_agent(&w.admin, channel, &made).await,
        no("connection_not_ready")
    );
    seated_unapproved(channel).await;
    assert_eq!(w.post(&w.admin.token, &turn("restore")).await.0, 200);
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));

    // The fifty: full, the fifty-first is not approved; one of the fifty still is.
    let held = w.approved(&made).await;
    w.sql(&format!(
        "UPDATE hosted_agent_connection SET approved_channel_ids = approved_channel_ids || \
             ARRAY(SELECT gen_random_uuid() FROM generate_series(1, {})) WHERE id = '{}'",
        50 - held,
        made.connection
    ))
    .await;
    let over = w.new_channel(&w.admin, "public").await;
    assert_eq!(
        w.seat_agent(&w.admin, over, &made).await,
        no("channel_limit_reached")
    );
    seated_unapproved(over).await;
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));

    // The door is closed on this server: outside agents are not delivered to, or no card is raised.
    let (made, _) = w.full().await;
    let closed = [
        w.behind(false, |state| state).await,
        w.behind(true, |state| {
            state.with_mentions(momo_server::config::MentionSettings {
                hosted_inplace_grant_enabled: false,
                ..Default::default()
            })
        })
        .await,
    ];
    for shut in &closed {
        let channel = w.new_channel(&w.admin, "public").await;
        assert_eq!(
            shut.seat_agent(&w.admin, channel, &made).await,
            no("hosted_delivery_disabled")
        );
        assert_eq!(w.listed(&made, channel).await, 0);
        // It says nothing false of a channel that is approved already.
        assert_eq!(
            shut.seat_agent(&w.admin, w.channel, &made).await,
            yes("history")
        );
        assert_eq!(w.listed(&made, w.channel).await, 1);
    }

    // Somebody's own agent has its own road (증보 13 PX2): seated as before, and not spoken of.
    w.sql(&format!(
        "UPDATE agent SET classification = 'personal', classification_source = 'self_registration', \
             personal_external_owner_id = owner_human_id, co_managing_owner_id = NULL WHERE member_id = '{}'",
        made.agent
    ))
    .await;
    let channel = w.new_channel(&w.admin, "public").await;
    let (status, body) = w.add(&w.admin, channel, made.agent, json!({})).await;
    assert_eq!((status, keys(&body)), (200, vec!["membership"]));
    assert_eq!(w.listed(&made, channel).await, 0);
}

/// A tier chosen while seating wins; the approval beside it says that one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_read_tier_chosen_with_the_seat_is_the_one_that_holds() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, credential) = w.full().await;
    let w = w
        .behind(true, |state| state.with_channel_access_layer_enabled(true))
        .await;
    for (tier, sees_the_past) in [
        (None, false),
        (Some("mention_thread"), false),
        (Some("since_approved"), false),
        (Some("history"), true),
    ] {
        let channel = w.new_channel(&w.admin, "public").await;
        let before = "앉히기 전에 한 이야기";
        assert_eq!(w.say(&w.admin, channel, None, before).await.0, 201);
        let more = tier.map_or(json!({}), |tier| json!({"readTier": tier}));
        let (status, body) = w.add(&w.admin, channel, made.agent, more).await;
        assert_eq!(status, 200, "{body}");
        // With the switch on, a seat nobody chose a tier for reads the thread it is called in.
        let holds = tier.unwrap_or("mention_thread");
        assert_eq!(body["hostedApproval"], yes(holds), "{tier:?}");
        assert_eq!(body["readGrant"]["tier"].as_str(), tier);
        let rows = w.granted(&made, channel).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["effective_read_tier"], json!(holds));

        let since = "앉힌 뒤에 한 이야기";
        assert_eq!(w.say(&w.admin, channel, None, since).await.0, 201);
        let (_, text) = w.read(&credential, channel).await;
        assert_eq!(text.contains(before), sees_the_past, "{tier:?}: {text}");
        assert_eq!(
            text.contains(since),
            matches!(tier, Some("since_approved" | "history")),
            "{tier:?}: {text}"
        );
    }

    // Refused as it was, and then nothing is approved either: a tier cannot be chosen for a seat that stands.
    let channel = w.new_channel(&w.admin, "public").await;
    let outside = w.person("admin").await;
    w.seat_agent(&outside, channel, &made).await;
    let (status, body) = w
        .add(
            &w.admin,
            channel,
            made.agent,
            json!({"readTier": "history"}),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(w.listed(&made, channel).await, 0);
    assert!(w.granted(&made, channel).await.is_empty());
}

/// A person calls while an administrator is approving the channel: the send read the agent before the approval
/// and gets to the card after it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_made_while_the_channel_was_being_approved_raises_no_card() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, credential) = w.full().await;
    let outside = w.person("admin").await;
    let channel = w.new_channel(&w.admin, "public").await;
    w.seat_agent(&outside, channel, &made).await;

    // Hold the connection's card slot, as a seat does until it commits, and approve under it.
    let mut seating = w.su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("momo.in_place_grant:{}", made.connection))
        .execute(&mut *seating)
        .await
        .unwrap();
    let call = w.ask(&w.admin, channel, &made, "같은 순간의 부름");
    let approve = async {
        until_waiting(&w.su, "pg_advisory_xact_lock").await;
        sqlx::query(
            "UPDATE hosted_agent_connection SET approved_channel_ids = approved_channel_ids || $2::uuid \
              WHERE id = $1",
        )
        .bind(made.connection)
        .bind(channel)
        .execute(&mut *seating)
        .await
        .unwrap();
        seating.commit().await.unwrap();
    };
    tokio::join!(call, approve);
    assert_eq!(
        (
            w.cards(&made, channel, "pending").await,
            w.runs(&made, channel).await,
            w.jobs(&made, channel).await
        ),
        (0, 1, 1)
    );
    let claim = w.tool(&credential, "oort_jobs_claim", json!({})).await;
    assert!(claim.to_string().contains("같은 순간의 부름"), "{claim}");
}

/// PostgreSQL ends one side of a lock cycle. Seating, taking out and calling are run once more, and once only.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_deadlock_victim_is_run_once_more() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (made, _) = w.full().await;
    let channel = w.new_channel(&w.admin, "public").await;
    // A sequence is not rolled back, so the first `times` writes of this agent's row fail and the next stand.
    let clear = "DROP TRIGGER IF EXISTS victim_8092 ON membership; DROP TRIGGER IF EXISTS victim_8092 ON agent_run; \
                 DROP FUNCTION IF EXISTS victim_8092(); DROP SEQUENCE IF EXISTS victim_8092;";
    let victims_of = |table: &str, agent: &str, times: i32| {
        format!(
            "{clear} CREATE SEQUENCE victim_8092; GRANT USAGE ON SEQUENCE victim_8092 TO PUBLIC; \
             CREATE FUNCTION victim_8092() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
               IF NEW.{agent} = '{}' AND nextval('victim_8092') <= {times} THEN \
                 RAISE EXCEPTION 'a lock cycle' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$; \
             CREATE TRIGGER victim_8092 BEFORE INSERT OR UPDATE ON {table} \
               FOR EACH ROW EXECUTE FUNCTION victim_8092();",
            made.agent
        )
    };
    let victims = |times| victims_of("membership", "member_id", times);
    let path = format!("/channels/{channel}/members/{}", made.agent);
    let remove = || w.call(reqwest::Method::DELETE, &w.admin.token, &path, None);

    w.sql(&victims(1)).await;
    assert_eq!(w.seat_agent(&w.admin, channel, &made).await, yes("history"));
    assert_eq!(w.granted(&made, channel).await.len(), 1);
    w.sql(&victims(1)).await;
    assert_eq!(remove().await.0, 200);
    assert_eq!(w.revoked(&made, channel).await.len(), 1);

    w.sql(&victims(2)).await;
    assert_eq!(w.add(&w.admin, channel, made.agent, json!({})).await.0, 500);
    assert_eq!(w.listed(&made, channel).await, 0);

    // A call that lost to somebody seating the agent: one message and one job, or neither.
    for (times, words, status, left) in [(1, "한 번 졌어요", 201, 1), (2, "두 번 졌어요", 500, 0)]
    {
        let jobs = w.jobs(&made, w.channel).await;
        w.sql(&victims_of("agent_run", "agent_member_id", times))
            .await;
        let text = format!("@{} {words}", made.handle);
        let (said, body) = w.say(&w.admin, w.channel, None, &text).await;
        assert_eq!(said, status, "{body}");
        let written = format!("SELECT count(*) FROM message WHERE body = '{text}'");
        assert_eq!(
            (w.count(&written).await, w.jobs(&made, w.channel).await),
            (left, jobs + left),
            "{words}"
        );
    }
    w.sql(clear).await;
}

/// Nobody else's seat changes: the same answer, and none of the locks an outside agent's takes.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn seating_a_person_says_and_locks_nothing_new() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let person = w.person("member").await;
    let managed = w.managed_agent().await;
    let channel = w.new_channel(&w.admin, "public").await;
    // The caller's own standing and the channel are held elsewhere the whole time.
    let mut held = w.su.begin().await.unwrap();
    for sql in [
        format!(
            "SELECT 1 FROM workspace_membership WHERE member_id = '{}' FOR UPDATE",
            w.admin.id
        ),
        format!("SELECT 1 FROM channel WHERE id = '{channel}' FOR NO KEY UPDATE"),
    ] {
        sqlx::query(&sql).execute(&mut *held).await.unwrap();
    }
    for member in [person.id, managed] {
        let seated = w.add(&w.admin, channel, member, json!({}));
        let (status, body) = tokio::time::timeout(Duration::from_secs(5), seated)
            .await
            .expect("waits for neither");
        assert_eq!((status, keys(&body)), (200, vec!["membership"]));
    }
    held.rollback().await.unwrap();
}
