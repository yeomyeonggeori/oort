//! #8092 — ADR-0162 증보 28 · 30: an outside agent's product and picture, chosen by a person after it has come in, and whether a
//! call waits for one that is asleep. Through the real router as `momo_app`.
//!
//! | test | proves | RED |
//! |---|---|---|
//! | `whoever_may_rename_an_agent_says_what_it_is` | PR-T1: an administrator and the owner; nobody else, no other workspace, no agent's or developer's key, and the choice stays; one's own agent is its owner's alone | the gate taken out of `put_product` |
//! | `a_choice_is_one_known_product_and_null_takes_it_back` | PR-T2: closed body; an ended connection; `null` also clears what an older connection says; 409 without a connection; one audit row and one broadcast for a change and none for the same again | `AND id = $3` on the `UPDATE` of `choose_agent_product_in_tx` |
//! | `a_person_gives_an_agent_a_picture` | PR-T5: the formats, size and bytes of one's own picture; an agent that is only invited; who may; another agent's upload is none of this one's; the audit names the person; a picture replaces the one before | `.by(member_id)` in the audit; `member_id` taken out of the lookup |
//! | `a_call_to_an_agent_that_nothing_wakes_says_when_it_is_asleep` | 증보 30: ninety seconds and three minutes; to the caller and the managers; not of one at work | `holding` taken out of `asleep_in_tx` |
//! | `an_agent_that_is_sent_a_signal_is_never_asleep` | a subscription, one that stopped, a doorbell; one that ran out is none; with the switch of the wake addresses off too | `true` or `open.doorbell` in `asleep_in_tx` made `false`; `s.expires_at > clock.now` taken out of `wake_facts_of_connections_in_tx` |

use super::*;
use momo_drive::StubDriveArchive;

const DRIVE: &str = "http://drive.invalid";

/// As [`awake`], with an archive for pictures.
async fn open() -> World {
    World::boot_with(|mut state| {
        Arc::make_mut(&mut state.webhook).doorbell_enabled = true;
        state.with_drive(Arc::new(StubDriveArchive::new(DRIVE)))
    })
    .await
}

fn png(width: u32, tag: &[u8]) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&16u32.to_be_bytes());
    bytes.extend_from_slice(&[8, 6, 0, 0, 0]);
    bytes.extend_from_slice(tag);
    bytes
}

impl World {
    async fn choose(&self, token: &str, agent: Uuid, product: Value) -> (u16, Value) {
        let path = format!("/agents/{agent}/product");
        let body = Some(json!({ "product": product }));
        let (status, _, body) = self.call(Method::PUT, token, &path, body).await;
        (status, body)
    }

    /// The agent's row in the roster `who` reads.
    async fn face(&self, who: &Person, agent: Uuid) -> Value {
        let (status, _, page) = self.get(&who.token, "/roster").await;
        assert_eq!(status, 200, "{page}");
        let mut rows = page["members"].as_array().expect("members").iter();
        let row = rows.find(|row| row["id"] == json!(agent));
        row.unwrap_or_else(|| panic!("no {agent}")).clone()
    }

    async fn developer(&self, who: Uuid) -> String {
        let ws = self.ws;
        momo_db::with_tenant_tx(&momo_app_pool().await, ws, move |conn| {
            Box::pin(async move {
                let card = momo_auth::NewDevCard {
                    label: "outside".to_string(),
                    tool: momo_auth::DevTool::Cli,
                    scopes: momo_auth::DEV_SCOPES.map(String::from).to_vec(),
                    channel_ids: None,
                    expires_in_days: 7,
                };
                let policy = momo_auth::WorkspaceDevAccessPolicy::default_unconfigured();
                let card =
                    momo_auth::issue_dev_card_with_policy_in_tx(conn, ws, who, &card, &policy)
                        .await?;
                Ok(card.unwrap_or_else(|refusal| panic!("{refusal:?}")).secret)
            })
        })
        .await
        .expect("a developer token")
    }

    async fn upload(&self, token: &str, agent: Uuid, mime: &str, size: i64) -> (u16, Value) {
        let path = format!("/agents/{agent}/avatar/uploads");
        let body = Some(json!({"name": "face.png", "mime": mime, "size": size}));
        let (status, _, body) = self.call(Method::POST, token, &path, body).await;
        (status, body)
    }

    /// An upload `token` began for the agent, with `bytes` at the archive.
    async fn uploaded(&self, token: &str, agent: Uuid, bytes: &[u8]) -> Uuid {
        let (status, begun) = self
            .upload(token, agent, "image/png", bytes.len() as i64)
            .await;
        assert_eq!(status, 201, "{begun}");
        let url = begun["uploadUrl"].as_str().expect("uploadUrl");
        let put = self
            .http
            .put(url.replace(DRIVE, &self.base))
            .header("content-type", "image/png")
            .body(bytes.to_vec());
        assert_eq!(put.send().await.expect("the archive").status(), 200);
        uuid(&begun["id"])
    }

    async fn complete(&self, token: &str, agent: Uuid, media: Uuid) -> (u16, Value) {
        let path = format!("/agents/{agent}/avatar/{media}/complete");
        let (status, _, body) = self.call(Method::POST, token, &path, None).await;
        (status, body)
    }

    async fn broadcasts(&self, agent: Uuid) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'broadcast' \
                AND payload::text LIKE '%member.renamed%' AND payload::text ILIKE '%{agent}%'",
            self.ws
        ))
        .await
    }

    /// Nothing was heard of the agent for that much longer.
    async fn silent(&self, made: &Made, seconds: i64) {
        let by = format!("interval '{seconds} seconds'");
        self.force(&format!(
            "UPDATE hosted_agent_connection SET proved_at = proved_at - {by} WHERE id = '{id}'; \
             UPDATE hosted_agent_liveness SET last_inbox_read_at = last_inbox_read_at - {by}, \
                    last_claim_at = last_claim_at - {by}, last_run_event_at = last_run_event_at - {by}, \
                    last_ping_at = last_ping_at - {by}, last_tool_call_at = last_tool_call_at - {by}, \
                    last_tool_error_at = last_tool_error_at - {by} WHERE connection_id = '{id}'; \
             UPDATE hosted_agent_wake_address SET last_seen_at = last_seen_at - {by} WHERE connection_id = '{id}'; \
             UPDATE audit_log SET created_at = created_at - {by} \
              WHERE actor_member_id = '{agent}' AND action LIKE 'agent_port%'",
            id = made.connection,
            agent = made.agent
        ))
        .await;
    }

    /// What `who` reads beside `run` in both places: `(asleep, asleepAtMs)`.
    async fn sleeps(&self, who: &Person, run: Uuid) -> (Option<bool>, Option<i64>) {
        let mut read = Vec::new();
        for path in [
            format!("/channels/{}/agent-runs/progress?limit=50", self.channel),
            "/agent-runs?state=active&limit=50".to_string(),
        ] {
            let (status, _, page) = self.get(&who.token, &path).await;
            assert_eq!(status, 200, "{page}");
            let mut runs = page["runs"].as_array().expect("runs").iter();
            let row = runs.find(|row| row["id"] == json!(run)).expect("the run");
            read.push((row["asleep"].as_bool(), row["asleepAtMs"].as_i64()));
        }
        assert!(read[0].0 == read[1].0 && read[0].1 == read[1].1, "{read:?}");
        read.remove(0)
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_may_rename_an_agent_says_what_it_is() {
    let _guard = test_lock().await;
    let w = open().await;
    let (member, guest) = (w.person("member").await, w.person("guest").await);
    let a = w.invite().await;
    let credential = w.enter(&a).await;
    for person in [&member, &guest] {
        seat(&w.su, w.ws, w.channel, person.id, "member").await;
    }
    let (status, _, shown) = w.get(&member.token, "").await;
    assert_eq!(status, 200, "{shown}");
    assert_eq!(shown["workspace"]["agentProductEditable"], true);
    assert_eq!(shown["workspace"]["agentAvatarEditable"], true);
    assert_eq!(shown["workspace"]["doorbellEnabled"], true);

    let (status, answer) = w.choose(&w.admin.token, a.agent, json!("dots")).await;
    assert_eq!((status, answer), (200, json!({"product": "dots"})));
    assert_eq!(w.face(&member, a.agent).await["product"], "dots");

    let there = World::boot().await;
    let developer = w.developer(w.admin.id).await;
    for (who, token) in [
        ("a member", &member.token),
        ("a guest", &guest.token),
        ("the agent", &credential),
        ("a developer connection of an administrator", &developer),
        ("another workspace", &there.admin.token),
    ] {
        let (status, answer) = w.choose(token, a.agent, json!("muse")).await;
        assert_eq!(status, 403, "{who}: {answer}");
        let (status, _) = w.upload(token, a.agent, "image/png", 10).await;
        assert_eq!(status, 403, "{who}");
        let path = format!("/agents/{}/avatar", a.agent);
        let (status, _, _) = w.call(Method::DELETE, token, &path, None).await;
        assert_eq!(status, 403, "{who}");
    }
    assert_eq!(w.face(&member, a.agent).await["product"], "dots");
    // Only an administrator is told that there is no such agent.
    for (token, told) in [(&w.admin.token, 404), (&member.token, 403)] {
        for nobody in [Uuid::new_v4(), w.admin.id] {
            assert_eq!(w.choose(token, nobody, json!("dots")).await.0, told);
            assert_eq!(w.upload(token, nobody, "image/png", 10).await.0, told);
        }
    }

    // Somebody's own agent: its owner, and not an administrator.
    w.make_personal(&a, &member).await;
    assert_eq!(w.choose(&w.admin.token, a.agent, Value::Null).await.0, 403);
    assert_eq!(
        w.upload(&w.admin.token, a.agent, "image/png", 10).await.0,
        403
    );
    assert_eq!(w.face(&member, a.agent).await["product"], "dots");
    assert_eq!(
        w.choose(&member.token, a.agent, json!("pickle")).await.0,
        200
    );
    assert_eq!(w.face(&member, a.agent).await["product"], "pickle");
    w.uploaded(&member.token, a.agent, &png(16, b"own")).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_choice_is_one_known_product_and_null_takes_it_back() {
    let _guard = test_lock().await;
    let w = open().await;
    let a = w.invite().await;
    w.enter(&a).await;
    let path = format!("/agents/{}/product", a.agent);
    for bad in [
        json!({}),
        json!({"product": "Dots"}),
        json!({"product": "chatgpt"}),
        json!({"product": "dots", "name": "x"}),
        json!([]),
    ] {
        let (status, _, answer) = w
            .call(Method::PUT, &w.admin.token, &path, Some(bad.clone()))
            .await;
        assert_eq!(status, 400, "{bad}: {answer}");
    }
    assert!(w.face(&w.admin, a.agent).await.get("product").is_none());

    let before = w.broadcasts(a.agent).await;
    for product in [json!("dots"), json!("dots"), json!("grokbot")] {
        assert_eq!(w.choose(&w.admin.token, a.agent, product).await.0, 200);
    }
    assert_eq!(w.broadcasts(a.agent).await - before, 2, "one for a change");
    let lines = w
        .text(&format!(
            "SELECT string_agg(concat_ws(' ', actor_member_id, subject_member_id, detail->>'old', detail->>'new'), '|' \
                               ORDER BY created_at) \
               FROM audit_log WHERE workspace_id = '{}' AND action = 'agent.product.set'",
            w.ws
        ))
        .await;
    let (by, of) = (w.admin.id, a.agent);
    assert_eq!(
        lines,
        Some(format!("{by} {of} dots|{by} {of} dots grokbot"))
    );

    // An ended connection has a face too, and an older one of the same agent does not speak once the choice is taken back.
    w.force(&format!(
        "UPDATE hosted_agent_connection SET status = 'disconnected' WHERE id = '{id}'; \
         INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, created_by, created_at, product) \
         SELECT workspace_id, agent_member_id, 'expired', created_by, created_at - interval '1 day', 'muse' \
           FROM hosted_agent_connection WHERE id = '{id}'",
        id = a.connection
    ))
    .await;
    assert_eq!(w.face(&w.admin, a.agent).await["product"], "grokbot");
    let (status, answer) = w.choose(&w.admin.token, a.agent, Value::Null).await;
    assert_eq!((status, answer), (200, json!({"product": null})));
    assert!(w.face(&w.admin, a.agent).await.get("product").is_none());
    assert_eq!(
        w.choose(&w.admin.token, a.agent, json!("dots")).await.0,
        200
    );
    assert_eq!(w.face(&w.admin, a.agent).await["product"], "dots");

    // An agent of this server has no connection to choose for.
    let (own, ws) = (Uuid::new_v4(), w.ws);
    run(
        &w.su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{own}', '{ws}', 'agent', '서버 에이전트', 'm{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, classification, \
                                classification_status, classification_source, classified_at) \
               VALUES ('{own}', '{ws}', 'hermes-agent', 'https://cohosted-agent.invalid/v1', '{by}', 'team', \
                       'classified', 'team_registration', now()); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{own}', 'member')",
            h = &own.simple().to_string()[..12],
        ),
    )
    .await;
    let (status, answer) = w.choose(&w.admin.token, own, json!("hermes")).await;
    assert_eq!(status, 409, "{answer}");
    assert_eq!(answer["error"]["code"], "agent_has_no_connection");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_person_gives_an_agent_a_picture() {
    let _guard = test_lock().await;
    let w = open().await;
    // Only invited: it has not come in.
    let (a, other) = (w.invite().await, w.invite().await);
    let admin = &w.admin.token;
    for (mime, size, refused) in [
        ("image/svg+xml", 10, 400),
        ("image/png", 0, 413),
        ("image/png", 5 * 1024 * 1024 + 1, 413),
    ] {
        assert_eq!(w.upload(admin, a.agent, mime, size).await.0, refused);
    }
    // What the bytes are decides, and how large they are drawn.
    let not_a_picture = w.uploaded(admin, a.agent, b"<svg onload=alert(1)>").await;
    assert_eq!(w.complete(admin, a.agent, not_a_picture).await.0, 409);
    let vast = w.uploaded(admin, a.agent, &png(4097, b"vast")).await;
    assert_eq!(w.complete(admin, a.agent, vast).await.0, 422);
    assert!(w.face(&w.admin, a.agent).await.get("avatarUrl").is_none());

    let first = w.uploaded(admin, a.agent, &png(16, b"first")).await;
    for elsewhere in [other.agent, w.admin.id] {
        assert_eq!(w.complete(admin, elsewhere, first).await.0, 404);
    }
    // It is nobody's own either.
    let mine = format!("/members/me/avatar/{first}/complete");
    assert_eq!(w.post(admin, &mine).await.0, 404);
    // Another administrator may finish it.
    let second_admin = w.admin_here().await;
    let (status, done) = w.complete(&second_admin.token, a.agent, first).await;
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["memberId"], json!(a.agent));
    let url = w.face(&w.admin, a.agent).await["avatarUrl"].clone();
    assert_eq!(url, done["avatarUrl"]);
    let (status, _, _) = w
        .get(
            admin,
            url.as_str()
                .unwrap()
                .split_once(&w.ws.to_string())
                .unwrap()
                .1,
        )
        .await;
    assert_eq!(status, 200, "its bytes");

    let next = w.uploaded(admin, a.agent, &png(16, b"second")).await;
    assert_eq!(w.complete(admin, a.agent, next).await.0, 200);
    assert_ne!(w.face(&w.admin, a.agent).await["avatarUrl"], url);
    assert_eq!(w.complete(admin, a.agent, first).await.0, 409, "replaced");
    let who = w
        .text(&format!(
            "SELECT string_agg(DISTINCT concat_ws(' ', action, actor_member_id), '|') FROM audit_log \
              WHERE target_id = '{}' AND action IN ('member.avatar_updated', 'member.avatar_upload_started')",
            a.agent
        ))
        .await
        .expect("audit rows");
    assert!(
        !who.contains(&a.agent.to_string()),
        "the agent did nothing: {who}"
    );
    assert!(
        who.contains(&format!("member.avatar_updated {}", second_admin.id)),
        "{who}"
    );

    let path = format!("/agents/{}/avatar", a.agent);
    for _ in 0..2 {
        let (status, _, _) = w.call(Method::DELETE, admin, &path, None).await;
        assert_eq!(status, 204);
    }
    assert!(w.face(&w.admin, a.agent).await.get("avatarUrl").is_none());

    // Twenty an hour for one agent, whoever begins them, and another agent has its own.
    w.force(&format!(
        "INSERT INTO member_avatar_media (workspace_id, member_id, name, mime, size_bytes, status) \
         SELECT '{}', '{}', 'x.png', 'image/png', 1, 'failed' FROM generate_series(1, 20)",
        w.ws, a.agent
    ))
    .await;
    assert_eq!(w.upload(admin, a.agent, "image/png", 10).await.0, 429);
    assert_eq!(w.upload(admin, other.agent, "image/png", 10).await.0, 201);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_to_an_agent_that_nothing_wakes_says_when_it_is_asleep() {
    let _guard = test_lock().await;
    // With wake addresses and without: whether an agent is asleep does not hang on that switch.
    for w in [awake().await, open().await] {
        let people = [
            w.person("member").await,
            w.person("member").await,
            w.person("member").await,
        ];
        let a = w.invite().await;
        let credential = w.enter(&a).await;
        for person in &people {
            seat(&w.su, w.ws, w.channel, person.id, "member").await;
        }
        let [caller, onlooker, guest] = &people;
        let run = w.called(caller, &a, "자는 비서에게", 0).await;

        // It came in just now: not before three minutes after that.
        let now = chrono::Utc::now().timestamp_millis();
        let (said, from) = w.sleeps(caller, run).await;
        let wait = from.expect("a moment") - now;
        assert!(
            said.is_none() && (170_000..=180_500).contains(&wait),
            "{wait}"
        );
        // Silent for hours, and called just now: ninety seconds after the call.
        w.silent(&a, 7_200).await;
        let (said, from) = w.sleeps(caller, run).await;
        let wait = from.expect("a moment") - now;
        assert!(
            said.is_none() && (80_000..=91_000).contains(&wait),
            "{wait}"
        );

        let run = w.called(caller, &a, "한참 전에 부른 일", 2).await;
        let guests = w.called(guest, &a, "손님이 부른 일", 2).await;
        let role = |role: &str| {
            format!(
                "UPDATE workspace_membership SET role = '{role}' WHERE member_id = '{}'",
                guest.id
            )
        };
        w.force(&role("guest")).await;
        for (who, run, told) in [
            (caller, run, Some(true)),
            (&w.admin, run, Some(true)),
            (onlooker, run, None),
            (guest, guests, None),
        ] {
            assert_eq!(w.sleeps(who, run).await, (told, None));
        }
        w.force(&role("member")).await;

        // It looked in a moment ago and took nothing.
        w.tool(&credential, "oort_ping", json!({"state": "idle"}))
            .await;
        let (said, from) = w.sleeps(caller, run).await;
        assert!(said.is_none() && from.is_some(), "it is up");
        w.silent(&a, 7_200).await;
        assert_eq!(w.sleeps(caller, run).await, (Some(true), None));

        // Stopped, or over: other words say that.
        for (what, stop, go) in [
            (
                "paused",
                format!(
                    "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'",
                    a.agent
                ),
                format!(
                    "UPDATE agent_profile SET paused = false WHERE agent_member_id = '{}'",
                    a.agent
                ),
            ),
            (
                "its credential is dead",
                format!(
                    "UPDATE token SET revoked_at = now() WHERE hosted_connection_id = '{}'",
                    a.connection
                ),
                format!(
                    "UPDATE token SET revoked_at = NULL WHERE hosted_connection_id = '{}'",
                    a.connection
                ),
            ),
        ] {
            w.force(&stop).await;
            assert_eq!(w.sleeps(caller, run).await, (None, None), "{what}");
            w.force(&go).await;
            assert_eq!(w.sleeps(caller, run).await, (Some(true), None), "{what}");
        }

        // It takes one of them: that one is taken, and the others wait for an agent at work, however long it says nothing.
        let job = w.tool(&credential, "oort_job_start", json!({})).await;
        assert!(find(&job, "leaseHandle").is_some(), "{job}");
        w.silent(&a, 1_200).await;
        for run in [run, guests] {
            assert_eq!(w.sleeps(&w.admin, run).await, (None, None), "at work");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_that_is_sent_a_signal_is_never_asleep() {
    let _guard = test_lock().await;
    for w in [awake().await, open().await] {
        let a = w.invite().await;
        w.enter(&a).await;
        let run = w.called(&w.admin, &a, "쉬는 비서에게", 600).await;
        w.silent(&a, 86_400).await;
        let asleep = || w.sleeps(&w.admin, run);
        assert_eq!(asleep().await, (Some(true), None));
        let its = format!("WHERE connection_id = '{}'", a.connection);

        w.subscription(&a).await;
        assert_eq!(asleep().await, (None, None), "subscribed");
        w.force(&format!(
            "UPDATE agent_port_event_subscription SET suspended_at = now(), consecutive_failures = 5 {its}"
        ))
        .await;
        assert_eq!(asleep().await, (None, None), "its signals stopped");
        // Not renewed: nothing wakes it any more.
        w.force(&format!(
            "UPDATE agent_port_event_subscription SET expires_at = now() - interval '1 second' {its}"
        ))
        .await;
        assert_eq!(asleep().await, (Some(true), None), "it ran out");
        w.force(&format!("DELETE FROM agent_port_event_subscription {its}"))
            .await;

        w.doorbell(&a).await;
        assert_eq!(asleep().await, (None, None), "a doorbell");
    }
    // A doorbell on a server that rings none wakes nobody.
    let w = World::boot().await;
    let a = w.invite().await;
    w.enter(&a).await;
    let run = w.called(&w.admin, &a, "울리지 않는 초인종", 600).await;
    w.silent(&a, 86_400).await;
    w.doorbell(&a).await;
    assert_eq!(w.sleeps(&w.admin, run).await, (Some(true), None));
}
