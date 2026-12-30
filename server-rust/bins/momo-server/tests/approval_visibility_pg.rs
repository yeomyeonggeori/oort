//! ADR-0186 R-f, ADR-0177 D17 and ADR-0204 D7. Exercise the reads and both decision routes on PG.
mod common;
#[path = "cases/approval_world.rs"]
mod world;
use common::approval_rows;
use momo_db::{sqlx, PgPool};
use momo_test_support::role_pool;
use serde_json::{json, Value};
use uuid::Uuid;
use world::{Person::*, *};

const AUDIENCE: &str = "/v1/mcp/agent-port";
async fn exec(su: &PgPool, sql: &str, ids: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

const SCOPES: &str = "ARRAY['agent:port:connect','agent:inbox:read','agent:jobs:read','messages:read','messages:write','workspace:propose','workspace:initiate']::text[]";

async fn seed_connection(su: &PgPool, ws: Uuid, agent: Uuid, owner: Uuid, channel: Uuid) -> Uuid {
    let connection = Uuid::new_v4();
    sqlx::query(&format!(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,{SCOPES},$4)"
    ))
    .bind(connection)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(vec![channel])
    .execute(su)
    .await
    .expect("hosted connection");
    let bearer = Uuid::new_v4().to_string();
    let token_id: Uuid = sqlx::query_scalar(&format!(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),{SCOPES}, \
                'hosted agent port','hosted_active',$4,$5,$6) RETURNING id"
    ))
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .bind(connection)
    .bind(AUDIENCE)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("hosted bearer");
    exec(
        su,
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, proved_at=now(), \
           proved_by=$4 WHERE workspace_id=$1 AND id=$2",
        &[ws, connection, token_id, agent],
    )
    .await;
    connection
}

async fn pushed(w: &World, approval: Uuid, who: Person) -> bool {
    let msg: Uuid = sqlx::query_scalar("SELECT request_message_id FROM approval WHERE id=$1")
        .bind(approval)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let pool = role_pool(
        "momo_notifier",
        &momo_test_support::role_password("MOMO_NOTIFIER_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;
    let ws = w.ws;
    momo_db::with_tenant_tx(&pool, ws, move |conn| {
        Box::pin(async move { momo_push::judge_targets(conn, ws, msg).await })
    })
    .await
    .unwrap()
    .iter()
    .any(|t| t.member_id == w.ids[&who])
}

async fn hosted(w: &World, a: Uuid, owner: Uuid, room: Uuid) -> Uuid {
    exec(&w.su,"UPDATE agent SET model='hosted-agent', \
           base_url='https://hosted-agent.invalid/disabled',config=jsonb_build_object('execution_mode','hosted_dial_in') \
           WHERE member_id=$1",&[a]).await;
    exec(
        &w.su,
        "INSERT INTO agent_profile(agent_member_id,workspace_id,updated_by,paused) \
           VALUES($1,$2,$3,false) ON CONFLICT DO NOTHING",
        &[a, w.ws, owner],
    )
    .await;
    seed_connection(&w.su, w.ws, a, owner, room).await
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn history_floor_applies_to_progress_events_and_both_routes() {
    let w = World::new().await;
    let a = w.bots[&Bot::Asker];
    hosted(&w, a, w.ids[&HostOwner], w.room).await;
    let card = w.raise(&Card::Tool).await;
    seed_device(&w.su, w.ws, w.ids[&Guest]).await;
    assert_eq!(w.told(Guest, card).await, (Some(true), 1));
    assert!(pushed(&w, card, Guest).await);
    exec(
        &w.su,
        "UPDATE membership SET history_from_seq=(SELECT last_seq+1 FROM channel_seq WHERE \
           channel_id=$1) WHERE channel_id=$1 AND member_id=$2",
        &[w.room, w.ids[&Guest]],
    )
    .await;
    let (list, inbox) = approval_rows(&w.http, &w.base, w.ws, &w.tokens[&Guest], card).await;
    assert!(list.is_none() && inbox.is_none());
    assert_eq!(w.get(Guest, "inbox").await.1["todoCount"], 0);
    assert!(!pushed(&w, card, Guest).await);
    let run: Uuid = sqlx::query_scalar("SELECT run_id FROM approval WHERE id=$1")
        .bind(card)
        .fetch_one(&w.su)
        .await
        .unwrap();

    for path in [
        format!("agent-runs/{run}/events"),
        "agent-runs?state=active&scope=team".into(),
        format!("channels/{}/agent-runs/progress?state=all", w.room),
    ] {
        let (s, page) = w.get(Guest, &path).await;
        assert_eq!(s, 200);
        assert!(!page.to_string().contains(&card.to_string()));
        if path.ends_with("events") {
            let events = page["events"].as_array().unwrap();
            assert!(events
                .iter()
                .any(|e| e["kind"].as_str().unwrap().contains("approval")));
            for event in events {
                if event["kind"].as_str().unwrap().contains("approval") {
                    for key in ["approvalId", "actorMemberId", "code"] {
                        assert!(event[key].is_null(), "{event}");
                    }
                }
            }
        } else {
            let runs = page["runs"].as_array().unwrap();
            assert_eq!(runs.len(), 1);
            for key in ["approvalId", "approvalExpiresAtMs", "bundle"] {
                assert!(runs[0][key].is_null(), "{key}");
            }
        }
    }
    // Keep the run itself visible to both viewers. Only the card is before the guest's floor.
    exec(
        &w.su,
        "UPDATE agent_run SET trigger_message_id=NULL WHERE id=$1",
        &[run],
    )
    .await;
    use momo_push::live_activity::{resolve_live_activity_status_in_tx, LiveActivityStatus};
    for (person, expected) in [
        (Member, LiveActivityStatus::AwaitingApproval),
        (Guest, LiveActivityStatus::Running),
    ] {
        let viewer = w.ids[&person];
        let ws = w.ws;
        let activity = momo_db::with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move {
                resolve_live_activity_status_in_tx(conn, ws, run, viewer, false).await
            })
        })
        .await
        .unwrap()
        .expect("a visible run");
        assert_eq!(activity.status, expected);
    }
    hidden_on_both_routes(&w, Guest, run, card).await;
    let queued: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job' AND \
           payload->>'resume_from_approval_id'=$2 AND payload->>'approved_by'=$3",
    )
    .bind(w.ws)
    .bind(card.to_string())
    .bind(w.ids[&Guest].to_string())
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(queued, 0);
    w.clear().await;
}

async fn hidden_on_both_routes(w: &World, who: Person, run: Uuid, card: Uuid) {
    for approve in [true, false] {
        let (s, b) = w.press(who, card, approve, Value::Null).await;
        assert_eq!((s, b["status"].as_str()), (404, Some("not_found")));
        let response = w
            .http
            .post(format!("{}/v1/agent-runs/{run}/approval-decisions", w.base))
            .bearer_auth(&w.tokens[&who])
            .json(&json!({"approvalId":card,"approve":approve,"clientDecisionId":Uuid::new_v4()}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 404);
        assert_eq!(
            response.json::<Value>().await.unwrap()["status"],
            "not_found"
        );
        assert_eq!(w.status(card).await, "pending");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn initiative_queries_are_batched_and_push_rechecks_ownership() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;
    let w = World::new().await;
    let owner = w.ids[&Admin];
    seed_device(&w.su, w.ws, owner).await;
    let count = SqlCount::default();
    let _capture = tracing_subscriber::registry()
        .with(count.clone())
        .set_default();
    let mut first = Uuid::nil();
    let mut costs = [0; 2];
    for n in 0..=100 {
        if n > 0 {
            let a = seed_agent(&w.su, w.ws, &format!("hosted-{n}"), owner).await;
            let room = w.channel("dm", None, &[owner, a]).await;
            let conn = hosted(&w, a, owner, room).await;
            let run = w.run(a).await;
            exec(
                &w.su,
                "UPDATE agent_run SET channel_id=$2, \
           trigger_message_id=NULL,input=jsonb_build_object('hold','agent_initiated') WHERE id=$1",
                &[run, room],
            )
            .await;
            let mut payload = w
                .proposal(
                    a,
                    run,
                    "channel.create",
                    vec![json!({"name":format!("rv-{n}"),"kind":"private"})],
                )
                .await;
            payload["origin"] = json!("agent_initiated");
            payload["initiative"] = json!({"connection_id":conn});
            let id = w.insert(run, a, room, "workspace_action", payload).await;
            if n == 1 {
                first = id;
            }
        }
        if [0, 1, 20, 100].contains(&n) {
            for (index, path) in ["approvals", "inbox"].into_iter().enumerate() {
                count.take();
                let (s, page) = w.get(Admin, path).await;
                let cost = count.take();
                assert_eq!(s, 200);
                let rows = page[if path == "inbox" {
                    "approvalsPending"
                } else {
                    "approvals"
                }]
                .as_array()
                .unwrap();
                let yes = rows.iter().filter(|row| row["canDecide"] == true).count();
                println!(
                    "initiative n={n} {path} SQL={cost}, yes={yes}, todo={}",
                    page["todoCount"]
                );
                assert_eq!(rows.len(), if index == 1 { n.min(20) } else { n });
                assert_eq!(yes, rows.len());
                assert!(cost > 0);
                if n == 1 {
                    costs[index] = cost;
                }
                if n > 1 {
                    assert_eq!(cost, costs[index], "{path} with {n} agents");
                }
                if path == "inbox" {
                    assert_eq!(page["todoCount"], n);
                }
            }
        }
    }
    assert!(pushed(&w, first, Admin).await);
    exec(
        &w.su,
        "UPDATE agent SET owner_human_id=$2 WHERE member_id=(SELECT requested_by FROM approval \
           WHERE id=$1)",
        &[first, w.ids[&Owner]],
    )
    .await;
    assert!(!pushed(&w, first, Admin).await);
    exec(
        &w.su,
        "UPDATE agent SET owner_human_id=$2 WHERE member_id=(SELECT requested_by FROM approval \
           WHERE id=$1)",
        &[first, owner],
    )
    .await;
    assert!(pushed(&w, first, Admin).await);
    let revoke =
        "UPDATE token SET revoked_at = now() WHERE actor_member_id = (SELECT requested_by FROM \
           approval WHERE id=$1)";
    exec(&w.su, revoke, &[first]).await;
    // Until reconciliation the connection is active. Only the push skips the token check.
    assert!(pushed(&w, first, Admin).await);
    // The revoked card need not be in the inbox's first twenty rows.
    let (status, page) = w.get(Admin, "approvals").await;
    assert_eq!(status, 200);
    let rows = page["approvals"].as_array().unwrap();
    assert_eq!(
        rows.iter().find(|row| row["id"] == json!(first)).unwrap()["canDecide"],
        false
    );
    let (status, inbox) = w.get(Admin, "inbox").await;
    assert_eq!(status, 200);
    assert_eq!(inbox["todoCount"], 99);
    let (status, refusal) = w.press(Admin, first, true, Value::Null).await;
    assert_eq!(
        (status, refusal["status"].as_str()),
        (409, Some("action_args_invalid"))
    );
    assert_eq!(w.status(first).await, "pending");
    exec(&w.su, "UPDATE token SET revoked_at=NULL WHERE actor_member_id=(SELECT requested_by FROM approval \
           WHERE id=$1)", &[first]).await;
    let before = pushed(&w, first, Admin).await;
    exec(&w.su,"UPDATE workspace SET settings=settings || '{\"agent_initiative\":false}'::jsonb WHERE id=$1",&[w.ws]).await;
    let after = pushed(&w, first, Admin).await;
    let (yes, todo) = w.told(Admin, first).await;
    let (s, body) = w.press(Admin, first, true, Value::Null).await;
    assert_eq!(
        (s, body["status"].as_str(), todo),
        (409, Some("action_args_invalid"), 0)
    );
    assert_eq!(w.status(first).await, "pending");
    w.clear().await;
    assert!(before && !after && yes == Some(false));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn a_renewed_call_still_names_only_the_other_participant() {
    let w = World::new().await;
    let room = w
        .channel("dm", None, &[w.ids[&Caller], w.ids[&Member]])
        .await;
    let url = format!("{}/v1/workspaces/{}/channels/{room}", w.base, w.ws);
    let call = w
        .http
        .post(format!("{url}/dm-agents"))
        .bearer_auth(&w.tokens[&Caller])
        .json(&json!({"agentMemberId":w.bots[&Bot::Asker]}))
        .send()
        .await
        .unwrap();
    let first: Value = call.json().await.unwrap();
    let id: Uuid = serde_json::from_value(first["request"]["admissionId"].clone()).unwrap();
    let old: Uuid = serde_json::from_value(first["request"]["approvalIds"][0].clone()).unwrap();
    assert_eq!(w.told(Member, old).await, (Some(true), 1));
    assert_eq!(w.told(Caller, old).await, (Some(false), 0));
    exec(
        &w.su,
        "UPDATE dm_agent_admission SET expires_at=expires_at-interval '2 days' WHERE id=$1",
        &[id],
    )
    .await;
    exec(
        &w.su,
        "UPDATE approval SET expires_at=expires_at-interval '2 days' WHERE id=$1",
        &[old],
    )
    .await;
    exec(
        &w.su,
        "UPDATE agent_run SET deadline_at=deadline_at-interval '2 days' WHERE \
           input->>'dm_admission_id'=$1::uuid::text",
        &[id],
    )
    .await;
    assert_eq!(w.told(Member, old).await, (Some(false), 0));
    let again: Value = w
        .http
        .post(format!("{url}/dm-agent-requests/{id}/again"))
        .bearer_auth(&w.tokens[&Caller])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let new: Uuid = serde_json::from_value(again["request"]["approvalIds"][0].clone()).unwrap();
    assert_ne!(old, new);
    assert_eq!(w.told(Member, new).await, (Some(true), 1));
    assert_eq!(w.told(Caller, new).await, (Some(false), 0));
    check(&w, Caller, new, true, 403, "forbidden", "pending").await;
    check(&w, Member, new, false, 200, "rejected", "rejected").await;
    let (s, all) = w.get(Member, "approvals?status=all").await;
    assert_eq!(s, 200);
    assert_eq!(all["approvals"].as_array().unwrap().len(), 2);
    for row in all["approvals"].as_array().unwrap() {
        assert_eq!(row["canDecide"], false);
    }
    w.clear().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn official_install_policy_is_shared_by_reads_push_and_press() {
    let w = World::new().await;
    let id = "com.momo.plugins.github";
    let (orig, digest): (Value, String) =
        sqlx::query_as("SELECT manifest,manifest_digest FROM plugin_registry WHERE plugin_id=$1")
            .bind(id)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let mut restricted = orig.clone();
    restricted["momo"]["serverPolicy"]["allowedRoles"] = json!(["owner"]);
    sqlx::query(
        "UPDATE plugin_registry SET manifest=$2::jsonb, manifest_digest='sha256:' || \
           encode(sha256(convert_to(($2::jsonb)::text,'UTF8')), 'hex') WHERE plugin_id=$1",
    )
    .bind(id)
    .bind(restricted)
    .execute(&w.su)
    .await
    .unwrap();
    let card = w
        .raise(&Card::Action {
            by: Bot::Asker,
            id: "plugin.install",
            args: |_| vec![json!({"pluginId":"com.momo.plugins.github"})],
            helper: true,
        })
        .await;
    let admin = w.told(Admin, card).await;
    let owner = w.told(Owner, card).await;
    seed_device(&w.su, w.ws, w.ids[&Admin]).await;
    seed_device(&w.su, w.ws, w.ids[&Owner]).await;
    assert!(!pushed(&w, card, Admin).await);
    assert!(pushed(&w, card, Owner).await);
    check(&w, Admin, card, true, 403, "role_required", "pending").await;
    check(&w, Owner, card, true, 200, "approved", "approved").await;
    sqlx::query("UPDATE plugin_registry SET manifest=$2,manifest_digest=$3 WHERE plugin_id=$1")
        .bind(id)
        .bind(orig)
        .bind(digest)
        .execute(&w.su)
        .await
        .unwrap();
    w.clear().await;
    assert_eq!(owner, (Some(true), 1));
    assert_eq!(admin, (Some(false), 0));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn a_paused_agent_can_be_declined_but_not_admitted() {
    let w = World::new().await;
    let room = w
        .channel("dm", None, &[w.ids[&Caller], w.ids[&Member]])
        .await;
    let url = format!("{}/v1/workspaces/{}/channels/{room}", w.base, w.ws);
    let call: Value = w
        .http
        .post(format!("{url}/dm-agents"))
        .bearer_auth(&w.tokens[&Caller])
        .json(&json!({"agentMemberId":w.bots[&Bot::Asker]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let card: Uuid = serde_json::from_value(call["request"]["approvalIds"][0].clone()).unwrap();
    exec(
        &w.su,
        "INSERT INTO agent_profile(workspace_id,agent_member_id,paused,updated_by) \
           VALUES($1,$2,true,$3) ON CONFLICT(agent_member_id) DO UPDATE SET paused=true",
        &[w.ws, w.bots[&Bot::Asker], w.ids[&HostOwner]],
    )
    .await;
    let told = w.told(Member, card).await;
    check(&w, Member, card, true, 403, "args_invalid", "pending").await;
    check(&w, Member, card, false, 200, "rejected", "rejected").await;
    w.clear().await;
    assert_eq!(told, (Some(false), 0));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn count_and_first_page_prioritize_the_viewers_questions() {
    let w = World::new().await;
    let old = w.raise(&Card::Question(Caller)).await;
    sqlx::query("INSERT INTO \
           approval(workspace_id,run_id,channel_id,requested_by,action_type,payload,status,expires_at) \
           SELECT \
           workspace_id,run_id,channel_id,requested_by,action_type,payload,'pending',expires_at FROM \
           approval CROSS JOIN generate_series(1,1001) WHERE id=$1").bind(old).execute(&w.su).await.unwrap();
    let mine = w.raise(&Card::Question(Member)).await;
    let (status, page) = w.get(Caller, "inbox").await;
    assert_eq!(status, 200);
    assert_eq!(page["todoCount"], 1000);
    let (status, page) = w.get(Member, "inbox").await;
    assert_eq!(status, 200);
    assert_eq!(page["approvalsPending"].as_array().unwrap().len(), 20);
    assert_eq!(page["approvalsPending"][0]["id"], json!(mine));
    assert_eq!(page["approvalsPending"][0]["canDecide"], true);
    check(&w, Member, mine, true, 200, "approved", "approved").await;
    w.clear().await;
    assert_eq!(page["todoCount"], 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn member_pins_are_not_voters() {
    let w = World::new().await;
    let add = w
        .raise(&Card::Action {
            by: Bot::Asker,
            id: "channel.member.add",
            args: |_| vec![json!({"channel":"annex","memberHandles":["spare-1","spare-2"]})],
            helper: false,
        })
        .await;
    let (list, _) = approval_rows(&w.http, &w.base, w.ws, &w.tokens[&Admin], add).await;
    let pins = list.unwrap()["payload"]["action"]["pins"].clone();
    println!("members pins={pins}");
    assert_eq!(pins["members"].as_array().unwrap().len(), 2);
    for (who, yes) in [(Member, false), (Admin, true)] {
        assert_eq!(w.told(who, add).await.0, Some(yes));
        if yes {
            check(&w, who, add, true, 200, "approved", "approved").await;
        } else {
            check(&w, who, add, true, 403, "role_required", "pending").await;
        }
    }
    let q = w.raise(&Card::Question(Caller)).await;
    exec(
        &w.su,
        "UPDATE membership SET left_at=now() WHERE member_id=$1 AND channel_id=$2",
        &[w.ids[&Caller], w.room],
    )
    .await;
    assert_eq!(w.told(Admin, q).await, (Some(false), 0));
    check(&w, Caller, q, true, 404, "not_found", "pending").await;
    check(&w, Admin, q, true, 403, "forbidden", "pending").await;
    w.clear().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn an_expired_card_has_no_push_audience() {
    let w = World::new().await;
    let card = w.raise(&Card::Tool).await;
    seed_device(&w.su, w.ws, w.ids[&Member]).await;
    assert!(pushed(&w, card, Member).await);
    exec(
        &w.su,
        "UPDATE approval SET expires_at=now()-interval '1 second' WHERE id=$1",
        &[card],
    )
    .await;
    let told = w.told(Member, card).await;
    let wakes = pushed(&w, card, Member).await;
    check(&w, Member, card, true, 409, "expired", "expired").await;
    w.clear().await;
    assert_eq!(told, (Some(false), 0));
    assert!(!wakes);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn a_deleted_card_has_no_payload() {
    let w = World::new().await;
    let card = w.raise(&Card::Tool).await;
    check(&w, Member, card, false, 200, "rejected", "rejected").await;
    let message: Uuid = sqlx::query_scalar("SELECT request_message_id FROM approval WHERE id=$1")
        .bind(card)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let mut tx = w.su.begin().await.unwrap();
    momo_agent::message_copies::blank_copies_in_tx(&mut tx, w.ws, message)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    exec(&w.su,"UPDATE message SET state='deleted',body=NULL,props='{}',deleted_at=now() WHERE id=(SELECT \
           request_message_id FROM approval WHERE id=$1)",&[card]).await;
    let (s, page) = w.get(Guest, "approvals?status=all").await;
    assert_eq!(s, 200);
    w.clear().await;
    assert_eq!(page["approvals"][0]["id"], json!(card));
    assert_eq!(page["approvals"][0]["payload"], json!({}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn suspended_owners_and_team_editors_are_distinct() {
    let w = World::new().await;
    let team = w
        .raise(&Card::Action {
            by: Bot::Pet,
            id: "agent.rename",
            args: |_| vec![json!({"displayName":"팀 시험"})],
            helper: false,
        })
        .await;
    let personal = w
        .raise(&Card::Action {
            by: Bot::Personal,
            id: "agent.rename",
            args: |_| vec![json!({"displayName":"개인 시험"})],
            helper: false,
        })
        .await;
    for p in [PetOwner, PersonalOwner] {
        exec(
            &w.su,
            "UPDATE member SET status='suspended' WHERE id=$1",
            &[w.ids[&p]],
        )
        .await;
        assert!(matches!(w.get(p, "approvals").await.0, 401 | 403));
    }
    for card in [team, personal] {
        let (yes, todo) = w.told(Admin, card).await;
        if card == team {
            assert_eq!((yes, todo), (Some(true), 1));
            check(&w, Admin, card, true, 200, "approved", "approved").await;
        } else {
            assert_eq!((yes, todo), (Some(false), 0));
            check(&w, Admin, card, true, 403, "role_required", "pending").await;
        }
    }
    w.clear().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn invite_claim_stays_off_the_card() {
    let w = World::new().await;
    let card = w
        .raise(&Card::Action {
            by: Bot::Asker,
            id: "invite.create",
            args: |_| vec![json!({})],
            helper: false,
        })
        .await;
    check(&w, Admin, card, true, 200, "approved", "approved").await;
    let (s, all) = w.get(Guest, "approvals?status=approved").await;
    assert_eq!(s, 200);
    let row = &all["approvals"][0];
    assert_eq!(row["id"], json!(card));
    assert!(row["payload"].get("secretClaim").is_none());
    assert_eq!(row["payload"]["action"]["id"], "invite.create");
    w.clear().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn a_left_dm_has_no_actionable_card() {
    let w = World::new().await;
    let room = w
        .channel("dm", None, &[w.ids[&Caller], w.ids[&Member]])
        .await;
    let agent = w.bots[&Bot::Asker];
    let run = w.run(agent).await;
    let card = w
        .insert(
            run,
            agent,
            room,
            "tool_call",
            json!({"tool_call":{"name":"send_message","arguments":"{}","arguments_json":{}}}),
        )
        .await;
    let seq: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id=$1")
        .bind(room)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let left = w
        .http
        .put(format!(
            "{}/v1/workspaces/{}/channels/{room}/dm-leave",
            w.base, w.ws
        ))
        .bearer_auth(&w.tokens[&Member])
        .json(&json!({"seenSeq":seq}))
        .send()
        .await
        .unwrap();
    assert_eq!(left.status(), 204);
    assert_eq!(w.get(Member, "inbox").await.1["todoCount"], 0);
    let (s, page) = w.get(Member, "approvals?status=all").await;
    assert_eq!(s, 200);
    assert!(page["approvals"].as_array().unwrap().is_empty());
    let (s, p) = w.get(Member, "agent-runs?state=active&scope=team").await;
    assert_eq!(s, 200);
    assert!(!p.to_string().contains(&card.to_string()));
    hidden_on_both_routes(&w, Member, run, card).await;
    w.clear().await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and the application and notifier roles"]
async fn avatar_preview_requires_current_room_membership() {
    use base64::Engine as _;
    let w = World::new().await;
    let other = World::new().await;
    let agent = w.bots[&Bot::Asker];
    let ws = w.ws;
    let run = w.run(agent).await;
    let input=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==").unwrap();
    let p = momo_messaging::process_avatar_image(&input, 1 << 20).unwrap();
    let image = momo_db::with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            momo_messaging::stage_avatar_image_in_tx(conn, ws, agent, agent, "generated", &p).await
        })
    })
    .await
    .unwrap();
    let card = w
        .insert(
            run,
            agent,
            w.room,
            "workspace_action",
            json!({
                "action": {
                    "id":"agent.profile.update",
                    "args":{"avatar":{"source":"staged","imageId":image}},
                    "pins":{"target":agent}
                }
            }),
        )
        .await;
    assert!(
        momo_db::with_tenant_tx(&w.app, ws, move |conn| Box::pin(async move {
            momo_messaging::bind_staged_image_to_approval_in_tx(conn, ws, image, card).await
        }))
        .await
        .unwrap()
    );
    let path = format!("approvals/{card}/avatar-preview");
    assert_eq!(w.get(Admin, &path).await.0, 200);
    assert_eq!(other.get(Admin, &path).await.0, 404);
    let (s, page) = other.get(Admin, "approvals").await;
    assert_eq!(s, 200);
    assert!(!page.to_string().contains(&card.to_string()));
    assert_eq!(other.press(Admin, card, true, Value::Null).await.0, 404);
    exec(
        &w.su,
        "UPDATE membership SET left_at=now() WHERE member_id=$1 AND channel_id=$2",
        &[w.ids[&Admin], w.room],
    )
    .await;
    let (s, page) = w.get(Admin, "approvals").await;
    assert_eq!(s, 200);
    assert!(!page.to_string().contains(&card.to_string()));
    let seen = w
        .http
        .get(format!("{}/v1/workspaces/{ws}/{path}", w.base))
        .bearer_auth(&w.tokens[&Admin])
        .send()
        .await
        .unwrap();
    let status = seen.status().as_u16();
    w.clear().await;
    assert_eq!(status, 404);
}

async fn check(
    w: &World,
    who: Person,
    card: Uuid,
    approve: bool,
    http: u16,
    receipt: &str,
    stored: &str,
) {
    let (s, b) = w.press(who, card, approve, Value::Null).await;
    assert_eq!((s, b["status"].as_str()), (http, Some(receipt)), "{b}");
    assert_eq!(w.status(card).await, stored);
}

/// The registered participant role applies even on a card without the admission-specific origin.
/// The ordinary executor must check the target before dispatch, for either verdict.
#[tokio::test]
#[ignore = "needs DATABASE_URL and application roles"]
async fn participant_role_requires_one_target_before_dispatch() {
    let w = World::new().await;
    let agent = w.bots[&Bot::Asker];
    for pin in [Value::Null, json!([w.ids[&Member]]), json!(w.ids[&Caller])] {
        let run = w.run(agent).await;
        let card = w
            .insert(
                run,
                agent,
                w.room,
                "workspace_action",
                json!({
                    "action":{"id":"dm.agent.admit","pins":{"target":pin},"args":{}}
                }),
            )
            .await;
        assert_eq!(w.told(Member, card).await, (Some(false), 0));
        for approve in [true, false] {
            check(&w, Member, card, approve, 403, "forbidden", "pending").await;
            let response = w
                .http
                .post(format!("{}/v1/agent-runs/{run}/approval-decisions", w.base))
                .bearer_auth(&w.tokens[&Member])
                .json(
                    &json!({"approvalId":card,"approve":approve,"clientDecisionId":Uuid::new_v4()}),
                )
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 403);
            assert_eq!(
                response.json::<Value>().await.unwrap()["status"],
                "forbidden"
            );
            assert_eq!(w.status(card).await, "pending");
        }
        w.clear().await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL and application roles"]
async fn card_projection_keeps_the_picker_and_only_display_fields() {
    let w = World::new().await;
    let agent = w.bots[&Bot::Asker];
    let run = w.run(agent).await;
    let card=w.insert(run,agent,w.room,"workspace_action",json!({
        "action":{"id":"hosted.channels.grant","pins":{"target":agent,"connection":Uuid::new_v4(),"hostedConnection":Uuid::new_v4()},
            "args":{"channels":["annex"],"connectionId":Uuid::new_v4()}},
        "execution":{"default_host_id":w.team_box,"host_candidates":[{"host_id":w.team_box,"display_name":"team","selectable":true,"path":"private"}]},
        "via_ai":{"source":"team_ai"},"secretClaim":{},"resume_model":"test","approval_reason":"test",
        "initiative":{"connection_id":Uuid::new_v4()}
    })).await;
    let (list, inbox) = approval_rows(&w.http, &w.base, w.ws, &w.tokens[&Admin], card).await;
    for row in [list, inbox] {
        assert_eq!(
            row.unwrap()["payload"],
            json!({
                "action":{"id":"hosted.channels.grant","pins":{"target":agent},"args":{"channels":["annex"]}},
                "execution":{"default_host_id":w.team_box,"host_candidates":[{"host_id":w.team_box,"display_name":"team","selectable":true}]}
            })
        );
    }
    w.clear().await;
}
