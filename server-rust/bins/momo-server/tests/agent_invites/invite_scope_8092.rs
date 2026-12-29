//! ADR-0162 증보 18, A-1228-14. Exercise real invites through the two agents' separate ports and wake addresses.
use super::*;

impl World {
    async fn registration(&self, enabled: bool) {
        run(&self.su, &format!(
            "UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', '{enabled}') WHERE id = '{}'", self.ws
        )).await;
    }

    async fn classified(&self, by: &Person, classification: &str, full: bool) -> Made {
        let handle = format!("m{}", &Uuid::new_v4().simple().to_string()[..12]);
        let mut body = json!({"displayName":"뮤즈", "handle":handle, "classification":classification, "isMyAssistant": true});
        if full {
            body["approvedScopes"] = json!(EIGHT);
        }
        let (status, _, answer) = self.create(by, self.channel, body).await;
        assert_eq!(status, 201, "{}", answer["error"]);
        let invite = &answer["invite"];
        assert_eq!(invite["classification"], classification);
        assert_eq!(invite["invitedByMemberId"], json!(by.id));
        assert_eq!(invite["channelId"], json!(self.channel));
        assert_eq!(
            invite["approvedScopes"],
            if full { json!(EIGHT) } else { json!(FIVE) }
        );
        Made {
            id: uuid(&invite["id"]),
            connection: uuid(&invite["connectionId"]),
            agent: uuid(&invite["agentMemberId"]),
            handle,
            channel: self.channel,
            code: answer["code"].as_str().unwrap().to_string(),
        }
    }

    async fn direct(&self, by: &Person, target: Uuid) -> Uuid {
        let (status, _, body) = self
            .call(
                Method::POST,
                &by.token,
                "/dms",
                Some(json!({"memberId":target})),
            )
            .await;
        assert!([200, 201].contains(&status), "{body}");
        uuid(&body["channel"]["id"])
    }

    async fn requests_for(&self, made: &Made) -> Vec<Value> {
        let path = format!(
            "/hosted-agent-connections/{}/seat-requests",
            made.connection
        );
        let (status, _, body) = self.get(&self.admin.token, &path).await;
        assert_eq!(status, 200, "{body}");
        body["seatRequests"].as_array().unwrap().clone()
    }

    async fn approve_personal(&self, made: &Made, other: &Person) {
        let requests = self.requests_for(made).await;
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["channelId"], json!(self.channel));
        assert_eq!(requests[0]["status"], "pending");
        let id = uuid(&requests[0]["seatRequestId"]);
        let path = format!("/hosted-seat-requests/{id}/decision");
        let yes = Some(json!({"approve": true}));
        let (status, _, body) = self
            .call(Method::POST, &self.admin.token, &path, yes.clone())
            .await;
        assert_eq!(
            (status, &body["error"]["code"]),
            (403, &json!("seat_request_self_approval"))
        );
        assert_eq!(self.approved(made).await, 0);
        let (status, _, body) = self.call(Method::POST, &other.token, &path, yes).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(self.approved(made).await, 1);
    }

    async fn quiet(&self, a: &Seated) {
        assert_eq!(self.value(&a.path).await, None);
        assert_eq!(self.ask_for_work(a).await["started"], false);
    }

    async fn say_here(&self, who: &Person, room: Uuid, words: &str) -> Uuid {
        let (status, body) = self.say(who, room, None, words).await;
        assert_eq!(status, 201, "{body}");
        uuid(&body["id"])
    }

    async fn assert_channel_unavailable(&self, a: &Seated) {
        let read = ("oort_conversation_read", json!({"channelId":self.channel}));
        let (status, _, body) = self.port(&a.credential, "tools/call", Some(read)).await;
        assert_eq!((status, &body["error"]["code"]), (409, &json!(-32004)));
        assert!(body.get("result").is_none());
    }

    async fn read_room(&self, a: &Seated, room: Uuid) -> String {
        self.tool(
            &a.credential,
            "oort_conversation_read",
            json!({"channelId":room}),
        )
        .await
        .to_string()
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn personal_requires_an_admin_and_registration_through_entry() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let guest = w.person("guest").await;
    let body =
        |value: Value| json!({"displayName":"뮤즈","handle":"choose","classification":value});
    for bad in [
        json!(null),
        json!(true),
        json!("owner_only"),
        json!("TEAM"),
        json!(""),
    ] {
        let (status, _, answer) = w.create(&w.admin, w.channel, body(bad)).await;
        assert_eq!(
            (status, &answer["error"]["code"]),
            (400, &json!("invalid_request"))
        );
    }
    let disabled = json!("personal_external_connections_disabled");
    let (status, _, answer) = w.create(&w.admin, w.channel, body(json!("personal"))).await;
    assert_eq!((status, &answer["error"]["code"]), (403, &disabled));
    for on in [false, true] {
        w.registration(on).await;
        for who in [&member, &guest] {
            for choice in ["team", "personal"] {
                let (status, _, answer) = w.create(who, w.channel, body(json!(choice))).await;
                assert_eq!(
                    (status, &answer["error"]["code"]),
                    (403, &json!("forbidden"))
                );
            }
        }
    }
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM member WHERE kind='agent' AND workspace_id='{}'",
            w.ws
        ))
        .await,
        0
    );
    let pending = w.classified(&w.admin, "personal", false).await;
    let waiting = w.classified(&w.admin, "personal", false).await;
    let (status, _, raw) = w.redeem(&waiting).await;
    assert_eq!(status, 200);
    let redeemed: Value = serde_json::from_str(&raw).unwrap();
    w.registration(false).await;
    let path = format!("/agent-invites/{}/renew", pending.id);
    let (status, _, answer) = w.post(&w.admin.token, &path).await;
    assert_eq!((status, &answer["error"]["code"]), (403, &disabled));
    assert_eq!(w.redeem(&pending).await.0, 404);
    assert_eq!(
        w.connect(redeemed["credential"].as_str().unwrap()).await.0,
        401
    );
    for made in [&pending, &waiting] {
        assert_eq!(w.status(made).await, "closed(inviter_not_eligible)");
        assert_eq!(w.live_credentials(made).await, 0);
        assert_eq!(w.approved(made).await, 0);
        assert_eq!(w.arrivals(made).await, 0);
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn only_the_maker_manages_the_personal_invite_and_hears_of_entry_in_their_dm() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    w.registration(true).await;
    let other = w.admin_here().await;
    let mut made = w.classified(&w.admin, "personal", true).await;
    let path = format!("/agent-invites/{}", made.id);
    assert_eq!(w.get(&other.token, &path).await.0, 404);
    for verb in ["cancel", "renew"] {
        assert_eq!(w.post(&other.token, &format!("{path}/{verb}")).await.0, 404);
    }
    let (status, _, list) = w.get(&other.token, "/agent-invites").await;
    assert_eq!((status, &list["invites"]), (200, &json!([])));
    let (status, _, copy) = w.post(&w.admin.token, &format!("{path}/renew")).await;
    assert_eq!(status, 201);
    assert_eq!(copy["invite"]["classification"], "personal");
    assert_eq!(copy["invite"]["approvedScopes"], json!(EIGHT));
    assert_eq!(copy["invite"]["agentMemberId"], json!(made.agent));
    assert_eq!(w.redeem(&made).await.0, 404);
    made.id = uuid(&copy["invite"]["id"]);
    made.code = copy["code"].as_str().unwrap().to_owned();
    let (status, _, raw) = w.redeem(&made).await;
    assert_eq!(status, 200);
    let redeemed: Value = serde_json::from_str(&raw).unwrap();
    let dm = uuid(&redeemed["channelId"]);
    assert_ne!(dm, w.channel);
    assert_eq!(w.direct(&w.admin, made.agent).await, dm);
    let key = redeemed["credential"].as_str().unwrap();
    assert_eq!(w.connect(key).await.0, 200);
    assert_eq!(w.redeem(&made).await.0, 404);
    assert_eq!(w.seats(&made).await, 1);
    assert_eq!(w.approved(&made).await, 0);
    assert!(w.requests_for(&made).await.is_empty());
    assert_eq!(w.count(&format!("SELECT count(*) FROM message WHERE channel_id='{dm}' AND client_msg_id='{}' AND props->>'source'='server.agent_invite.v1'",made.id)).await,1);
    let hello = w
        .tool(
            key,
            "oort_message_post",
            json!({"channelId":dm,"clientMsgId":Uuid::new_v4(),"body":"왔어요"}),
        )
        .await;
    assert!(find(&hello, "messageId").is_some(), "{hello}");
    let (_, _, page) = w
        .get(&w.admin.token, "/agent-owner-notifications?include=invite")
        .await;
    for action in ["invite_entered", "invite_reused"] {
        assert_eq!(w.all_notices(&made, action).await, 1);
        let row = page["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["action"] == action)
            .unwrap();
        assert_eq!(row["channelId"], json!(dm));
        assert_eq!(row["inviteId"], json!(made.id));
    }
    let path = "/hosted-agent-connections";
    let (status, _, list) = w.get(&other.token, path).await;
    assert_eq!((status, &list["connections"]), (200, &json!([])));
    let (_, _, one) = w
        .get(&w.admin.token, &format!("{path}/{}", made.connection))
        .await;
    let connection = &one["connection"];
    assert_eq!(connection["invocationScope"], "owner_channels");
    let (_, _, page) = w.get(&other.token, "/roster").await;
    let row = page["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(made.agent))
        .unwrap();
    assert_eq!(row["ownerHumanId"], json!(w.admin.id));
    for item in [connection, row] {
        assert_eq!(item["classification"], "personal");
        assert_eq!(item["callableBy"], "owner_only");
        assert_eq!(item["owner"], json!({"id":w.admin.id,"displayName":"사람"}));
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn same_name_different_codes_credentials_calls_and_wakes() {
    let _guard = test_lock().await;
    for scope in ["team", "personal"] {
        let (w, _) = World::awake().await;
        w.registration(true).await;
        let other = w.admin_here().await;
        let member = w.person("member").await;
        seat(&w.su, w.ws, w.channel, member.id, "member").await;
        let a = w.classified(&w.admin, scope, false).await;
        let b = w.invite_by(&other, w.channel).await;
        for (recipient, wrong) in [(&a, &b), (&b, &a)] {
            let mut crossed = recipient.clone();
            crossed.code.clone_from(&wrong.code);
            assert_eq!(w.redeem(&crossed).await.0, 404);
        }
        let a = w.seat_of(a).await;
        let b = w.seat_of(b).await;
        assert!(a.credential != b.credential && a.path != b.path);
        for agent in [&a, &b] {
            assert!(w.value(&agent.path).await.is_some());
            assert_eq!(w.ask_for_work(agent).await["started"], false);
        }
        if scope == "personal" {
            assert_eq!(w.seats(&a.made).await, 1);
            w.approve_personal(&a.made, &other).await;
            let direct = w.direct(&member, a.made.agent).await;
            w.say_here(&member, direct, "안녕하세요").await;
            let opening = w.said(&a.credential,"oort_message_post",json!({"channelId":w.channel,"clientMsgId":Uuid::new_v4(),"body":"질문 있어요"})).await;
            let root = uuid(&opening["messageId"]);
            assert_eq!(
                w.say(&member, w.channel, Some(root), "답해 주세요").await.0,
                201
            );
            let quote = json!({"clientMsgId":Uuid::new_v4(),"body":"이것도요","replyToId":root});
            assert_eq!(
                w.call(
                    Method::POST,
                    &member.token,
                    &format!("/channels/{}/messages", w.channel),
                    Some(quote)
                )
                .await
                .0,
                201
            );
            w.say_here(&member, w.channel, "뮤즈야 표로 줘").await;
            w.say_here(&member, w.channel, &format!("@{} 부탁해요", a.made.handle))
                .await;
            w.quiet(&a).await;
            w.quiet(&b).await;
        }
        w.call_agent(&a, "첫 번째 요청").await;
        assert!(w.value(&a.path).await.is_some());
        w.quiet(&b).await;
        let job = w.ask_for_work(&a).await;
        let work = &job["job"]["work"];
        assert_eq!(work["askedByInviter"], true);
        assert_eq!(uuid(&work["authorMemberId"]), w.admin.id);
        assert!(work["prompt"].as_str().unwrap().contains("첫 번째 요청"));
        assert_eq!(w.finish(&a, &job).await["next"], Value::Null);
        w.say_here(
            &member,
            w.channel,
            &format!("@{} 두 번째 요청", b.made.handle),
        )
        .await;
        assert!(w.value(&b.path).await.is_some());
        w.quiet(&a).await;
        let job = w.ask_for_work(&b).await;
        assert_eq!(uuid(&job["job"]["work"]["authorMemberId"]), member.id);
        assert_eq!(job["job"]["work"]["askedByInviter"], false);
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn full_personal_seat_needs_consent_and_keeps_the_personal_read_tier() {
    let _guard = test_lock().await;
    let door = momo_app_pool_with_max(WAKE_DOOR_CONNECTIONS).await;
    let w = World::boot_with(|s| {
        with_door(
            s.with_channel_access_layer_enabled(true),
            door,
            Duration::ZERO,
        )
    })
    .await;
    w.registration(true).await;
    let other = w.admin_here().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    w.say_here(&other, w.channel, "이전자료").await;
    let a = w
        .seat_of(w.classified(&w.admin, "personal", true).await)
        .await;
    assert!(w.value(&a.path).await.is_some());
    assert_eq!(w.ask_for_work(&a).await["started"], false);
    w.assert_channel_unavailable(&a).await;
    w.approve_personal(&a.made, &other).await;
    w.say_here(
        &member,
        w.channel,
        &format!("@{} 다른사람요청", a.made.handle),
    )
    .await;
    w.quiet(&a).await;
    w.say_here(&member, w.channel, "별개자료").await;
    w.call_agent(&a, "본인요청").await;
    let job = w.ask_for_work(&a).await;
    let work = &job["job"]["work"];
    assert_eq!(work["askedByInviter"], true);
    assert!(work["prompt"].as_str().unwrap().contains("본인요청"));
    let read = w.read_room(&a, w.channel).await;
    for text in ["이전자료", "별개자료", "다른사람요청"] {
        assert!(!read.contains(text), "{read}");
        assert!(!work.to_string().contains(text), "{work}");
    }
    assert_eq!(w.finish(&a, &job).await["next"], Value::Null);
    let dm = w.direct(&w.admin, a.made.agent).await;
    w.say_here(&w.admin, dm, "직접요청").await;
    assert!(w.value(&a.path).await.is_some());
    let work = w.ask_for_work(&a).await;
    assert_eq!(work["job"]["work"]["prompt"], "직접요청");
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn consenting_to_a_personal_agent_in_a_dm_does_not_grant_calls() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    w.registration(true).await;
    let mate = w.person("member").await;
    let a = w
        .seat_of(w.classified(&w.admin, "personal", true).await)
        .await;
    assert!(w.value(&a.path).await.is_some());
    assert_eq!(w.ask_for_work(&a).await["started"], false);
    let room = w.direct(&w.admin, mate.id).await;
    w.say_here(&mate, room, "입장전대화").await;
    let (status, _, body) = w
        .call(
            Method::POST,
            &w.admin.token,
            &format!("/channels/{room}/dm-agents"),
            Some(json!({"agentMemberId":a.made.agent})),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let request = &body["request"];
    let left = request["expiresAtMs"].as_i64().unwrap() - chrono::Utc::now().timestamp_millis();
    assert!((left - 86_400_000).abs() < 300_000);
    let id = uuid(&request["admissionId"]);
    let card:Uuid = sqlx::query_scalar("SELECT id FROM approval WHERE payload->>'dm_admission_id'=$1 AND payload->'action'->'pins'->>'target'=$2")
        .bind(id.to_string()).bind(mate.id.to_string()).fetch_one(&w.su).await.unwrap();
    w.quiet(&a).await;
    let (status, _, body) = w
        .call(
            Method::POST,
            &mate.token,
            &format!("/approvals/{card}/decision"),
            Some(json!({"approvalId":card,"approve":true,"clientDecisionId":Uuid::new_v4()})),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["status"], "approved");
    w.quiet(&a).await;
    let call = format!("@{} 일정 알려 줘", a.made.handle);
    w.say_here(&w.admin, room, &call).await;
    let job = w.ask_for_work(&a).await;
    assert_eq!(job["job"]["work"]["askedByInviter"], true);
    assert!(!job.to_string().contains("입장전대화"));
    let answer = uuid(&w.finish(&a, &job).await["messageId"]);
    w.say_here(&w.admin, room, "그럼 모레는?").await;
    let follow = w.ask_for_work(&a).await;
    assert_eq!(follow["job"]["work"]["prompt"], "그럼 모레는?");
    w.finish(&a, &follow).await;
    w.say_here(&mate, room, "주말은?").await;
    w.say_here(&mate, room, "뮤즈야 표로 줘").await;
    assert_eq!(w.say(&mate, room, Some(answer), "다시 해 줘").await.0, 201);
    let quote = json!({"clientMsgId":Uuid::new_v4(),"body":"다시 해 줘","replyToId":answer});
    assert_eq!(
        w.call(
            Method::POST,
            &mate.token,
            &format!("/channels/{room}/messages"),
            Some(quote)
        )
        .await
        .0,
        201
    );
    let line = w.say_here(&mate, room, &call).await;
    let notice = w.text(&format!("SELECT body FROM message WHERE channel_id='{room}' AND author_member_id='{}' AND seq > (SELECT seq FROM message WHERE id='{line}') ORDER BY seq LIMIT 1",a.made.agent)).await;
    assert_eq!(
        notice.as_deref(),
        Some("사람의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.")
    );
    w.quiet(&a).await;
    let read = w.read_room(&a, room).await;
    assert!(!read.contains("입장전대화"));
    assert!(read.contains("그럼 모레는?"), "{read}");
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn only_the_departing_owners_personal_agent_stops() {
    let _guard = test_lock().await;
    for loss in ["leave workspace", "suspend"] {
        let (w, _) = World::awake().await;
        w.registration(true).await;
        let other = w.admin_here().await;
        let by = w.person("owner").await;
        let a = w
            .seat_of(w.classified(&w.admin, "personal", false).await)
            .await;
        let b = w
            .seat_of(w.classified(&other, "personal", false).await)
            .await;
        let pending = w.classified(&w.admin, "personal", false).await;
        lose_inviter(&w, &by, &w.admin, loss).await;
        assert_eq!(w.status(&pending).await, "closed(inviter_not_eligible)");
        assert_eq!(w.live_credentials(&a.made).await, 0);
        assert_eq!(w.look(&a.path).await, over(true));
        assert_eq!(w.live_credentials(&b.made).await, 1);
        assert_eq!(w.connect(&b.credential).await.0, 200);
        let dm = w.direct(&other, b.made.agent).await;
        w.say_here(&other, dm, "계속해 줘").await;
        assert_eq!(
            w.ask_for_work(&b).await["job"]["work"]["prompt"],
            "계속해 줘"
        );
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL"]
async fn a_personal_invite_without_the_assistant_flag_never_auto_approves_a_seat() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    w.registration(true).await;
    let other = w.admin_here().await;
    let body = json!({"displayName":"뮤즈","handle":"personal","classification":"personal"});
    let (status, _, answer) = w.create(&w.admin, w.channel, body).await;
    assert_eq!(status, 201);
    let invite = &answer["invite"];
    assert_eq!(invite["isMyAssistant"], false);
    assert_eq!(invite["classification"], "personal");
    let path = format!("/agent-invites/{}/cancel", uuid(&invite["id"]));
    assert_eq!(
        w.post(&w.admin.token, &path).await.2["invite"]["status"],
        "cancelled"
    );

    let a = w
        .seat_of(w.classified(&w.admin, "personal", true).await)
        .await;
    let path = format!("/channels/{}/members", w.channel);
    let (status, _, added) = w
        .call(
            Method::POST,
            &other.token,
            &path,
            Some(json!({"memberId":a.made.agent})),
        )
        .await;
    assert_eq!((status, keys(&added)), (200, vec!["membership"]));
    assert_eq!(w.approved(&a.made).await, 0);
    assert!(w.value(&a.path).await.is_some());
    assert_eq!(w.ask_for_work(&a).await["started"], false);
    w.say_here(
        &other,
        w.channel,
        &format!("@{} 다른사람호출", a.made.handle),
    )
    .await;
    w.quiet(&a).await;
    w.assert_channel_unavailable(&a).await;
}
