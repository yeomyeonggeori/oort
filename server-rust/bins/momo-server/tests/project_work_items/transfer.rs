//! ADR-0236 WV-7a를 앱과 같은 길에서 확인해요.
use super::*;

pub(super) const PATH: &str = "/work-items/transfer";
fn preview(home: Uuid, project: Uuid, numbers: &[i64]) -> Value {
    json!({"preview":true,"channelId":home,"projectId":project,"numbers":numbers})
}
pub(super) async fn confirm(
    s: &Stage,
    who: &Person,
    home: Uuid,
    project: Uuid,
    numbers: &[i64],
) -> Value {
    let page = s
        .ok(who, Method::POST, PATH, preview(home, project, numbers))
        .await;
    let viewers: Vec<_> = page["newViewers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| &p["id"])
        .collect();
    assert_eq!(page["newViewerCount"], viewers.len());
    let items:Vec<_>=page["items"].as_array().unwrap().iter().map(|i|{
        let ids:Vec<_>=i["links"].as_array().unwrap().iter().map(|l|&l["id"]).collect();
        json!({"number":i["number"],"textVersion":i["textVersion"],"dueDate":i["dueDate"],"linkIds":ids})
    }).collect();
    json!({"preview":false,"channelId":home,"projectId":project,"keepInChannel":true,"newViewerIds":viewers,"items":items})
}

async fn batch(s: &Stage, n: i32) -> (Uuid, Uuid) {
    let project = id_of(&s.staffed().await);
    let home = s
        .channel("기획", &[s.lead.id, s.owner.id, s.other.id])
        .await;
    sqlx::query(
        "INSERT INTO work_item(workspace_id,number,home_channel_id,title,assignee_member_id,
        requested_by_member_id,on_behalf_of_member_id,created_by_member_id,open_status)
        SELECT $1,0,$2,'안내문 '||i,$3,$3,$3,$3,'in_progress' FROM generate_series(1,$4) i",
    )
    .bind(s.ws)
    .bind(home)
    .bind(s.lead.id)
    .bind(n)
    .execute(&s.su)
    .await
    .unwrap();
    (home, project)
}

async fn totals(s: &Stage) -> (i64, i64, i64, i64) {
    sqlx::query_as("SELECT
        (SELECT count(*) FROM work_item WHERE workspace_id=$1 AND transferred_at IS NOT NULL),
        (SELECT count(*) FROM work_item_step WHERE workspace_id=$1 AND ended_at IS NULL),
        (SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='work_item.transferred_to_project'),
        (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND payload #>> '{data,type}'='work_item.changed')")
        .bind(s.ws).fetch_one(&s.su).await.unwrap()
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn fifty_items_share_one_confirmation() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 51).await;
    let numbers: Vec<_> = (1..=50).collect();
    let request = confirm(&s, &s.lead, home, p, &numbers).await;
    assert_eq!(request["newViewerIds"], json!([s.member.id]));
    assert_eq!(totals(&s).await, (0, 0, 0, 0));
    let result = s.ok(&s.lead, Method::POST, PATH, request).await;
    assert_eq!(result, json!({"movedNumbers":numbers}));
    assert_eq!(totals(&s).await, (50, 50, 50, 100));
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT count(DISTINCT w.id),count(DISTINCT a.detail->>'batch_id')
         FROM work_item w JOIN work_item_step st ON st.workspace_id=w.workspace_id
            AND st.work_item_id=w.id AND st.ended_at IS NULL AND st.stage_id=w.stage_id
         JOIN audit_log a ON a.workspace_id=w.workspace_id AND a.target_id=w.id
            AND a.action='work_item.transferred_to_project' AND (a.detail->>'number')::bigint=w.number
            AND a.actor_member_id=$2 AND a.subject_member_id=$2
            AND a.detail - ARRAY['schema','number','origin_channel_id','project_id','keep_in_channel','batch_id']='{}'::jsonb
         WHERE w.workspace_id=$1 AND w.number BETWEEN 1 AND 50 AND w.open_status IS NULL
           AND w.keep_in_channel='안내문 '||w.number AND w.assignee_accepted_at IS NOT NULL",
    ).bind(s.ws).bind(s.lead.id).fetch_one(&s.su).await.unwrap();
    assert_eq!(counts, (50, 1));
    let single = confirm(&s, &s.lead, home, p, &[51]).await;
    s.ok(&s.lead, Method::POST, PATH, single).await;
    let list = format!("/channels/{home}/transferred-work-items");
    let first = s.ok(&s.other, Method::GET, &list, Value::Null).await;
    assert_eq!(first["items"].as_array().unwrap().len(), 50);
    assert_eq!(first["nextCursor"], 2);
    let last = s
        .ok(
            &s.other,
            Method::GET,
            &format!("{list}?cursor=2"),
            Value::Null,
        )
        .await;
    assert_eq!(
        last,
        json!({"items":[{"number":1,"title":"안내문 1","status":"planned"}],"nextCursor":null})
    );
    s.refused(&s.other, Method::GET, "/work-items/1", Value::Null, 404)
        .await;
    s.ok(
        &s.lead,
        Method::PATCH,
        "/work-items/1",
        json!({"title":"수정"}),
    )
    .await;
    s.ok(
        &s.lead,
        Method::POST,
        "/work-items/1/close",
        json!({"state":"cancelled"}),
    )
    .await;
    let last = s
        .ok(
            &s.other,
            Method::GET,
            &format!("{list}?cursor=2"),
            Value::Null,
        )
        .await;
    assert_eq!(
        last["items"][0],
        json!({"number":1,"title":"안내문 1","status":"cancelled"})
    );
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn last_write_keeps_the_batch_together() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 50).await;
    let req = confirm(&s, &s.lead, home, p, &(1..=50).collect::<Vec<_>>()).await;
    for (table,condition) in [
        ("audit_log","NEW.action='work_item.transferred_to_project' AND NEW.detail->>'number'='50'"),
        ("outbox","NEW.payload #>> '{data,payload,work_item_number}'='50' AND
             (SELECT count(*) FROM outbox WHERE workspace_id=NEW.workspace_id AND payload #>> '{data,type}'='work_item.changed')=99")
    ]{
        let name=format!("batch_{}",s.ws.simple());
        let sql=format!("CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.workspace_id='{}' AND {condition} THEN RAISE EXCEPTION '시험을 마쳐요'; END IF;
            RETURN NEW; END $$;
            CREATE TRIGGER {name} BEFORE INSERT ON {table} FOR EACH ROW EXECUTE FUNCTION {name}()",s.ws);
        sqlx::raw_sql(&sql).execute(&s.su).await.unwrap();
        let answer=s.call(&s.lead,Method::POST,PATH,req.clone()).await;
        sqlx::raw_sql(&format!("DROP TRIGGER {name} ON {table}; DROP FUNCTION {name}()")).execute(&s.su).await.unwrap();
        assert_eq!(answer.0,500,"{table} {answer:?}");
        assert_eq!(totals(&s).await,(0,0,0,0));
    }
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn simultaneous_confirmations_move_once() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 2).await;
    let both = confirm(&s, &s.lead, home, p, &[2, 1]).await;
    let one = confirm(&s, &s.lead, home, p, &[1]).await;
    let mut changed = both.clone();
    changed["items"][1]["textVersion"] = json!("다른 판");
    s.refused(&s.lead, Method::POST, PATH, changed, 409).await;
    assert_eq!(totals(&s).await, (0, 0, 0, 0));
    let (a, b) = tokio::join!(
        s.call(&s.lead, Method::POST, PATH, one.clone()),
        s.call(&s.lead, Method::POST, PATH, one)
    );
    assert_eq!(a, (200, json!({"movedNumbers":[1]})));
    assert_eq!(a, b);
    s.refused(&s.lead, Method::POST, PATH, both, 409).await;
    assert_eq!(totals(&s).await, (1, 1, 1, 2));
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn transfer_fields_stay_fixed() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    let req = confirm(&s, &s.lead, home, p, &[1]).await;
    s.ok(&s.lead, Method::POST, PATH, req).await;
    for set in [
        "origin_channel_id=NULL",
        "origin_last_event_seq=42",
        "transferred_at=NULL",
        "keep_in_channel=NULL",
        "origin_title_message_seq=42",
    ] {
        let err = sqlx::query(&format!("UPDATE work_item SET {set} WHERE workspace_id=$1"))
            .bind(s.ws)
            .execute(&s.su)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514")
        );
    }
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn only_visible_numbers_can_be_confirmed() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 2).await;
    let hidden = s.channel("편집", &[s.owner.id]).await;
    s.ok(
        &s.owner,
        Method::POST,
        "/work-items",
        json!({"title":"회의","homeChannelId":hidden}),
    )
    .await;
    let missing = s
        .raw(&s.lead.jwt, Method::POST, PATH, preview(home, p, &[1, 99]))
        .await;
    assert_eq!(missing.0, 404);
    for numbers in [vec![], vec![1, 1], (1..=51).collect()] {
        s.refused(&s.lead, Method::POST, PATH, preview(home, p, &numbers), 400)
            .await;
    }
    let ws = seed_workspace(&s.su).await;
    let other = person(&s.su, &s.http, &s.base, ws, "owner").await;
    let channel: Uuid = sqlx::query_scalar(
        "INSERT INTO channel(workspace_id,kind,name,created_by)
         VALUES ($1,'public','다른 공간',$2) RETURNING id",
    )
    .bind(ws)
    .bind(other.id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    let project: Uuid = sqlx::query_scalar(
        "INSERT INTO project(workspace_id,name,created_by_member_id)
        VALUES ($1,'제작',$2) RETURNING id",
    )
    .bind(ws)
    .bind(other.id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO work_item(workspace_id,number,title,home_channel_id,assignee_member_id,
        requested_by_member_id,on_behalf_of_member_id,created_by_member_id)
        SELECT $1,0,'작업',$2,$3,$3,$3,$3 FROM generate_series(1,4)",
    )
    .bind(ws)
    .bind(channel)
    .bind(other.id)
    .execute(&s.su)
    .await
    .unwrap();
    for req in [
        preview(home, p, &[1, 3]),
        preview(channel, p, &[1]),
        preview(home, project, &[1]),
        preview(home, p, &[1, 4]),
    ] {
        assert_eq!(s.raw(&s.lead.jwt, Method::POST, PATH, req).await, missing);
    }
    let list = format!("/channels/{home}/transferred-work-items");
    let req = preview(home, p, &[1]);
    for key in [agent_bearer(&s).await, developer_token(&s, s.lead.id).await] {
        assert_eq!(s.raw(&key, Method::POST, PATH, req.clone()).await.0, 403);
        assert_eq!(s.raw(&key, Method::GET, &list, Value::Null).await.0, 403);
    }
    // 사람 MCP에서 실제 쓰는 자격도 이 두 길에서는 앱 세션이 아니에요.
    let mcp = developer_token(&s, s.member.id).await;
    let tools: Value = s
        .http
        .post(format!("{}/v1/mcp/me", s.base))
        .bearer_auth(&mcp)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(tools["result"]["tools"].is_array(), "{tools}");
    assert!(!tools["result"]["tools"]
        .to_string()
        .contains("work_transfer"));
    assert_eq!(s.raw(&mcp, Method::POST, PATH, req.clone()).await.0, 403);
    assert_eq!(s.raw(&mcp, Method::GET, &list, Value::Null).await.0, 403);
    assert_eq!(s.raw("", Method::POST, PATH, req.clone()).await.0, 401);
    let guest = person(&s.su, &s.http, &s.base, s.ws, "guest").await;
    assert_eq!(
        s.raw(&guest.jwt, Method::POST, PATH, req.clone()).await,
        missing
    );
    assert_eq!(
        s.raw(&guest.jwt, Method::GET, &list, Value::Null).await,
        missing
    );
    assert_eq!(totals(&s).await.0, 0);
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn visible_events_share_one_numbering() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 2).await;
    sqlx::query(
        "INSERT INTO work_item_event(workspace_id,work_item_id,origin,kind,body)
        SELECT workspace_id,id,'server','action','기획' FROM work_item,generate_series(1,3)
        WHERE workspace_id=$1 AND number=2",
    )
    .bind(s.ws)
    .execute(&s.su)
    .await
    .unwrap();
    let mut request = confirm(&s, &s.lead, home, p, &[1, 2]).await;
    request["keepInChannel"] = json!(false);
    s.ok(&s.lead, Method::POST, PATH, request).await;
    sqlx::query("INSERT INTO work_item_tool_report(workspace_id,work_item_id,author_member_id,kind,body,client_request_id,request_hash,created_at)
        SELECT workspace_id,id,assignee_member_id,'note','기획','note',repeat('a',64),transferred_at
        FROM work_item WHERE workspace_id=$1 AND number=2").bind(s.ws).execute(&s.su).await.unwrap();
    let kept = s
        .ok(
            &s.other,
            Method::GET,
            &format!("/channels/{home}/transferred-work-items"),
            Value::Null,
        )
        .await;
    assert_eq!(kept, json!({"items":[],"nextCursor":null}));
    let own = s
        .ok(&s.lead, Method::GET, "/work-items/2/events", Value::Null)
        .await;
    assert!(own.get("toolReports").is_none());
    assert_eq!(own["events"].as_array().unwrap().len(), 3);
    assert!(s
        .ok(&s.lead, Method::GET, "/work-items/2", Value::Null)
        .await["workItem"]
        .get("toolReport")
        .is_none());
    let corrected = json!({"kind":"prompt","body":"수정","supersedesSeq":1});
    s.refused(
        &s.lead,
        Method::POST,
        "/work-items/2/events",
        corrected.clone(),
        400,
    )
    .await;
    for n in [1, 2] {
        let events = format!("/work-items/{n}/events");
        let prompt = json!({"kind":"prompt","body":"확인"});
        let first = s.ok(&s.member, Method::POST, &events, prompt.clone()).await;
        assert_eq!(first["event"]["seq"], 1);
        let second = s
            .ok(&s.member, Method::POST, &events, corrected.clone())
            .await;
        assert_eq!(second["event"]["seq"], 2);
        assert_eq!(second["event"]["supersedesSeq"], 1);
        let first = s
            .ok(
                &s.member,
                Method::GET,
                &format!("{events}?limit=1"),
                Value::Null,
            )
            .await;
        assert_eq!(first["events"][0]["seq"], 1);
        let cursor = first["nextCursor"].as_str().unwrap();
        let next = s
            .ok(
                &s.member,
                Method::GET,
                &format!("{events}?cursor={cursor}"),
                Value::Null,
            )
            .await;
        assert_eq!(next["events"][0]["seq"], 2);
        assert_eq!(next["events"][0]["supersedesSeq"], 1);
        assert!(next["nextCursor"].is_null());
        sqlx::query(
            "INSERT INTO work_item_event(workspace_id,work_item_id,origin,kind)
            SELECT workspace_id,id,'server','action' FROM work_item,generate_series(1,399)
            WHERE workspace_id=$1 AND number=$2",
        )
        .bind(s.ws)
        .bind(n)
        .execute(&s.su)
        .await
        .unwrap();
        let id: Uuid =
            sqlx::query_scalar("SELECT id FROM work_item WHERE workspace_id=$1 AND number=$2")
                .bind(s.ws)
                .bind(n)
                .fetch_one(&s.su)
                .await
                .unwrap();
        let mut tx = s.su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
            .bind(s.ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        for allowed in [true, false] {
            let cap = momo_server::routes::work_item_events::enforce_durable_event_cap_in_tx(
                &mut tx,
                s.ws,
                id,
                momo_server::dto::EventOrigin::Server,
                false,
            )
            .await
            .unwrap();
            assert_eq!(cap.is_ok(), allowed);
            if allowed {
                sqlx::query(
                    "INSERT INTO work_item_event(workspace_id,work_item_id,origin,kind)
                    VALUES ($1,$2,'server','action')",
                )
                .bind(s.ws)
                .bind(id)
                .execute(&mut *tx)
                .await
                .unwrap();
            }
        }
        sqlx::query(
            "INSERT INTO work_item_event(workspace_id,work_item_id,origin,kind,actor_member_id)
            SELECT $1,$2,'human','prompt',$3 FROM generate_series(1,97)",
        )
        .bind(s.ws)
        .bind(id)
        .bind(s.member.id)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            s.ok(&s.member, Method::POST, &events, prompt.clone()).await["event"]["seq"],
            500
        );
        s.refused(&s.member, Method::POST, &events, prompt, 409)
            .await;
    }
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn the_assignee_is_checked_under_lock() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    s.add(&s.lead, &format!("/projects/{p}"), s.owner.id).await;
    let req = confirm(&s, &s.owner, home, p, &[1]).await;
    let own = confirm(&s, &s.lead, home, p, &[1]).await;
    let mut tx = s.su.begin().await.unwrap();
    sqlx::query("UPDATE work_item SET assignee_member_id=$2 WHERE workspace_id=$1")
        .bind(s.ws)
        .bind(s.member.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let (answer, ()) = tokio::join!(s.call(&s.lead, Method::POST, PATH, own), async {
        s.wait_for_a_lock_waiter().await;
        tx.commit().await.unwrap();
    });
    assert_eq!(answer.0, 404);
    s.refused(&s.owner, Method::POST, PATH, req, 409).await;
    assert_eq!(totals(&s).await, (0, 0, 0, 0));
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn inbox_counts_the_person_who_moved_the_item() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 2).await;
    s.add(&s.lead, &format!("/projects/{p}"), s.owner.id).await;
    for (n, who) in [(1, &s.lead), (2, &s.owner)] {
        let req = confirm(&s, who, home, p, &[n]).await;
        s.ok(who, Method::POST, PATH, req).await;
    }
    let inbox = s.ok(&s.lead, Method::GET, "/inbox", Value::Null).await;
    let items: Vec<_> = inbox["workArrivalsPending"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["kind"] == "assigned")
        .collect();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["number"], 2);
    assert_eq!(items[0]["byMemberId"], json!(s.owner.id));
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn activity_and_plans_follow_channel_access() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    let request = confirm(&s, &s.lead, home, p, &[1]).await;
    s.ok(&s.lead, Method::POST, PATH, request).await;
    let room = s.channel("실행", &[s.agent, s.member.id]).await;
    let run: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run(workspace_id,agent_member_id,channel_id,work_item_id,status)
        SELECT workspace_id,$2,$3,id,'running' FROM work_item WHERE workspace_id=$1 RETURNING id",
    )
    .bind(s.ws)
    .bind(s.agent)
    .bind(room)
    .fetch_one(&s.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO agent_run_event(workspace_id,run_id,kind,actor_member_id,plan)
       VALUES ($1,$2,'started',NULL,NULL),($1,$2,'plan',$3,$4)",
    )
    .bind(s.ws)
    .bind(run)
    .bind(s.agent)
    .bind(json!([{"text":"자료","status":"completed"}]))
    .execute(&s.su)
    .await
    .unwrap();
    let approval_room = s.channel("확인", &[s.agent, s.member.id]).await;
    sqlx::query(
        "INSERT INTO approval(workspace_id,run_id,channel_id,requested_by,action_type)
                 VALUES($1,$2,$3,$4,'tool_call')",
    )
    .bind(s.ws)
    .bind(run)
    .bind(approval_room)
    .bind(s.agent)
    .execute(&s.su)
    .await
    .unwrap();
    assert_eq!(
        s.ok(&s.member, Method::GET, "/work-items", Value::Null)
            .await["workItems"][0]["activity"],
        "approval"
    );
    let confidential = async |channel: Uuid| {
        sqlx::query("INSERT INTO channel_file_policy (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode)
            VALUES ($1,$2,true,'channel_only','none','off')").bind(s.ws).bind(channel).execute(&s.su).await.unwrap();
    };
    confidential(approval_room).await;
    let check = async |yes: bool| {
        let get = async |url: &str| s.ok(&s.member, Method::GET, url, Value::Null).await;
        let list = get("/work-items").await;
        assert_eq!(
            list["workItems"][0]["activity"],
            if yes { "working" } else { "none" }
        );
        assert_eq!(
            get("/work-items?doer=agent").await["workItems"]
                .as_array()
                .unwrap()
                .len(),
            usize::from(yes)
        );
        let page = get("/work-items/1/events").await;
        for key in ["events", "subworkPlans"] {
            assert_eq!(
                page[key].as_array().unwrap().len(),
                usize::from(yes),
                "{key}"
            );
        }
    };
    check(true).await;
    for change in [
        "history_from_seq=2",
        "history_from_seq=NULL,role='guest'",
        "role='member',left_at=now()",
    ] {
        sqlx::query(&format!(
            "UPDATE membership SET {change} WHERE channel_id=$1 AND member_id=$2"
        ))
        .bind(room)
        .bind(s.member.id)
        .execute(&s.su)
        .await
        .unwrap();
        check(false).await;
    }
    sqlx::query("UPDATE membership SET left_at=NULL WHERE channel_id=$1")
        .bind(room)
        .execute(&s.su)
        .await
        .unwrap();
    check(true).await;
    confidential(room).await;
    check(false).await;
    sqlx::query("UPDATE channel_file_policy SET is_confidential=false WHERE channel_id=$1")
        .bind(room)
        .execute(&s.su)
        .await
        .unwrap();
    check(true).await;
    sqlx::query("UPDATE channel SET archived_at=now() WHERE id=$1")
        .bind(room)
        .execute(&s.su)
        .await
        .unwrap();
    check(false).await;
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn confirmation_takes_one_place_in_the_inbox() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    s.add(&s.lead, &format!("/projects/{p}"), s.owner.id).await;
    sqlx::query("UPDATE project_stage SET actor='person',handler=NULL,reviewer_member_id=NULL
          WHERE project_id=$1 AND position=(SELECT min(position) FROM project_stage WHERE project_id=$1)")
        .bind(p).execute(&s.su).await.unwrap();
    let req = confirm(&s, &s.owner, home, p, &[1]).await;
    s.ok(&s.owner, Method::POST, PATH, req).await;
    let page = s.ok(&s.lead, Method::GET, "/inbox", Value::Null).await;
    for (key, n) in [("workConfirmationsPending", 1), ("workArrivalsPending", 0)] {
        assert_eq!(
            page[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|i| i["number"] == 1)
                .count(),
            n,
            "{page}"
        );
    }
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn a_removed_title_and_the_channel_history_floor() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    sqlx::query("INSERT INTO work_item(workspace_id,number,home_channel_id,title,assignee_member_id,
        requested_by_member_id,on_behalf_of_member_id,created_by_member_id,created_via,title_source,title_message_seq)
        VALUES ($1,0,$2,'업무',$3,$3,$3,$3,'run','removed',7)").bind(s.ws).bind(home).bind(s.lead.id).execute(&s.su).await.unwrap();
    let mut req = confirm(&s, &s.lead, home, p, &[2]).await;
    s.refused(&s.lead, Method::POST, PATH, req.clone(), 400)
        .await;
    req["items"][0]["title"] = json!("새 제목");
    for (key, v) in [
        ("linkIds", json!([Uuid::new_v4()])),
        ("dueDate", json!("2027-02-01")),
    ] {
        let mut changed = req.clone();
        changed["items"][0][key] = v;
        s.refused(&s.lead, Method::POST, PATH, changed, 409).await;
    }
    let mut changed = req.clone();
    changed["newViewerIds"] = json!([]);
    s.refused(&s.lead, Method::POST, PATH, changed, 409).await;
    s.ok(&s.lead, Method::POST, PATH, req).await;
    let list = format!("/channels/{home}/transferred-work-items");
    for (floor, len) in [(8, 0), (7, 1)] {
        sqlx::query(
            "UPDATE membership SET history_from_seq=$3 WHERE channel_id=$1 AND member_id=$2",
        )
        .bind(home)
        .bind(s.other.id)
        .bind(floor)
        .execute(&s.su)
        .await
        .unwrap();
        let page = s.ok(&s.other, Method::GET, &list, Value::Null).await;
        assert_eq!(page["items"].as_array().unwrap().len(), len);
        if len == 1 {
            assert_eq!(page["items"][0]["title"], "새 제목");
        }
    }
    sqlx::query("INSERT INTO channel_file_policy (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode)
        VALUES ($1,$2,true,'channel_only','none','off')").bind(s.ws).bind(home).execute(&s.su).await.unwrap();
    s.refused(&s.other, Method::GET, &list, Value::Null, 404)
        .await;
    s.refused(&s.lead, Method::POST, PATH, preview(home, p, &[1]), 403)
        .await;
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn the_channel_policy_is_checked_under_lock() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    sqlx::query("INSERT INTO channel_file_policy (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode)
        VALUES ($1,$2,false,'channel_only','none','off')").bind(s.ws).bind(home).execute(&s.su).await.unwrap();
    let req = confirm(&s, &s.lead, home, p, &[1]).await;
    let mut tx = s.su.begin().await.unwrap();
    sqlx::query("UPDATE channel_file_policy SET is_confidential=true WHERE workspace_id=$1 AND channel_id=$2")
        .bind(s.ws).bind(home).execute(&mut *tx).await.unwrap();
    let (answer, ()) = tokio::join!(s.call(&s.lead, Method::POST, PATH, req), async {
        s.wait_for_a_lock_waiter().await;
        tx.commit().await.unwrap();
    });
    assert_eq!(answer.0, 404);
    assert_eq!(totals(&s).await, (0, 0, 0, 0));
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn participants_follow_the_project_roster() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 1).await;
    s.add(&s.lead, &format!("/projects/{p}"), s.other.id).await;
    sqlx::query("UPDATE membership SET role='admin' WHERE channel_id=$1 AND member_id=$2")
        .bind(home)
        .bind(s.other.id)
        .execute(&s.su)
        .await
        .unwrap();
    s.refused(&s.other, Method::POST, PATH, preview(home, p, &[1]), 403)
        .await;
    for person in [s.other.id, s.owner.id] {
        sqlx::query("INSERT INTO work_item_participant(workspace_id,work_item_id,member_id,added_by_member_id)
            SELECT workspace_id,id,$2,assignee_member_id FROM work_item WHERE workspace_id=$1")
            .bind(s.ws).bind(person).execute(&s.su).await.unwrap();
    }
    let req = confirm(&s, &s.lead, home, p, &[1]).await;
    s.ok(&s.lead, Method::POST, PATH, req).await;
    let remaining: Vec<Uuid> =
        sqlx::query_scalar("SELECT member_id FROM work_item_participant WHERE workspace_id=$1")
            .bind(s.ws)
            .fetch_all(&s.su)
            .await
            .unwrap();
    assert_eq!(remaining, vec![s.other.id]);
}

/// 360 직전(3923945149)의 목록·진행 SQL로 받은 HTTP 원문과 대조해요.
/// 기존 채널 시험과 같이 매번 바뀌는 UUID와 시각만 가려요.
#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn unmoved_channel_run_answers_match_before_360() {
    for case in ["confidential", "guest", "history"] {
        let s = Stage::new().await;
        if case == "guest" {
            s.workspace_role(s.lead.id, "guest").await;
        }
        let home = s.channel("실행", &[s.lead.id, s.agent]).await;
        match case {
            "confidential" => sqlx::query("INSERT INTO channel_file_policy
                (workspace_id,channel_id,is_confidential,export_scope,content_read_ceiling,organize_mode)
                SELECT workspace_id,id,true,'channel_only','none','off' FROM channel WHERE id=$1"),
            "guest" => sqlx::query("UPDATE membership SET role='guest' WHERE channel_id=$1"),
            _ => sqlx::query("UPDATE membership SET history_from_seq=1 WHERE channel_id=$1"),
        }.bind(home).execute(&s.su).await.unwrap();
        let item: Uuid = sqlx::query_scalar(
            "INSERT INTO work_item(workspace_id,number,home_channel_id,title,assignee_member_id,
                requested_by_member_id,on_behalf_of_member_id,created_by_member_id,open_status)
             VALUES($1,0,$2,'안내문',$3,$3,$3,$3,'in_progress') RETURNING id",
        )
        .bind(s.ws)
        .bind(home)
        .bind(s.lead.id)
        .fetch_one(&s.su)
        .await
        .unwrap();
        let run: Uuid = sqlx::query_scalar(
            "INSERT INTO agent_run(workspace_id,agent_member_id,channel_id,work_item_id,status)
             VALUES($1,$2,$3,$4,'running') RETURNING id",
        )
        .bind(s.ws)
        .bind(s.agent)
        .bind(home)
        .bind(item)
        .fetch_one(&s.su)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO agent_run_event(workspace_id,run_id,kind,actor_member_id,plan)
             VALUES ($1,$2,'started',NULL,NULL),($1,$2,'plan',$3,$4)",
        )
        .bind(s.ws)
        .bind(run)
        .bind(s.agent)
        .bind(json!([{"text":"자료","status":"completed"}]))
        .execute(&s.su)
        .await
        .unwrap();

        let mut masked = Masked {
            ids: vec![
                home.to_string(),
                s.lead.id.to_string(),
                run.to_string(),
                s.agent.to_string(),
            ],
        };
        let mut told = String::new();
        let list = format!("/work-items?channel={home}");
        let events = "/work-items/1/events";
        for path in [&list, &format!("{list}&doer=agent")] {
            let (status, raw) = s.raw(&s.lead.jwt, Method::GET, path, Value::Null).await;
            told.push_str(&format!("{status} {}\n", masked.mask(&raw)));
        }
        sqlx::query(
            "WITH a AS (INSERT INTO approval(workspace_id,run_id,channel_id,requested_by,action_type)
                VALUES($1,$2,$3,$4,'tool_call') RETURNING id)
             INSERT INTO agent_run_event(workspace_id,run_id,kind,approval_id,actor_member_id)
                SELECT $1,$2,'approval_requested',id,$4 FROM a")
            .bind(s.ws).bind(run).bind(home).bind(s.agent).execute(&s.su).await.unwrap();
        for (method, path, body) in [
            (Method::GET, list.as_str(), Value::Null),
            (
                Method::POST,
                events,
                json!({"kind":"prompt","body":"말","runId":run}),
            ),
            (Method::GET, events, Value::Null),
        ] {
            let (status, raw) = s.raw(&s.lead.jwt, method, path, body).await;
            told.push_str(&format!("{status} {}\n", masked.mask(&raw)));
        }
        let (member, guest) = include_str!("../support/channel_run_before_360.txt")
            .split_once("\n\n")
            .unwrap();
        let expected = if case == "guest" { guest } else { member };
        assert_eq!(
            told.strip_suffix('\n').unwrap(),
            expected.trim_end_matches('\n'),
            "{case}"
        );
    }
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn preview_and_send_finish_while_the_item_is_locked() {
    let s = Stage::new().await;
    let (home, p) = batch(&s, 2).await;
    let mut hold = s.su.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM work_item WHERE workspace_id=$1 AND number=2 FOR UPDATE")
        .bind(s.ws)
        .execute(&mut *hold)
        .await
        .unwrap();

    let req = tokio::time::timeout(
        Duration::from_secs(1),
        confirm(&s, &s.lead, home, p, &[1, 2]),
    )
    .await
    .expect("미리 보기가 업무 잠금을 기다려요");
    let moving = s
        .http
        .post(format!("{}/v1/workspaces/{}{PATH}", s.base, s.ws))
        .bearer_auth(&s.lead.jwt)
        .json(&req)
        .send();
    let sending = async {
        s.wait_for_a_lock_waiter().await;
        tokio::time::timeout(
            Duration::from_secs(1),
            s.ok(
                &s.other,
                Method::POST,
                &format!("/channels/{home}/messages"),
                json!({"body":"글","clientMsgId":Uuid::new_v4()}),
            ),
        )
        .await
        .expect("글 보내기가 옮기기를 기다려요");
    };
    let (answer, ()) = tokio::time::timeout(Duration::from_secs(4), async {
        tokio::join!(moving, sending)
    })
    .await
    .expect("옮기기 잠금 대기 시간 초과");
    let answer = answer.unwrap();
    assert_eq!(answer.status(), 409);
    assert_eq!(answer.headers()["retry-after"], "1");
    assert_eq!(
        answer.json::<Value>().await.unwrap()["error"]["code"],
        "work_item_lock_conflict"
    );
    assert_eq!(totals(&s).await, (0, 0, 0, 0));
    hold.rollback().await.unwrap();
    s.ok(&s.lead, Method::POST, PATH, req).await;
    assert_eq!(totals(&s).await.0, 2);
}

#[tokio::test]
#[ignore = "PostgreSQL에서 확인해요"]
async fn leaving_during_transfer_has_no_deadlocks() {
    let mut s = Stage::new().await;
    // 담당의 멤버십에서 멈춘 뒤 다음 사람의 나가기를 겹쳐요.
    if s.lead.id > s.member.id {
        std::mem::swap(&mut s.lead, &mut s.member);
    }
    let project = id_of(&s.staffed().await);
    let deadlocks = "SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()";
    let before: i64 = sqlx::query_scalar(deadlocks)
        .fetch_one(&s.su)
        .await
        .unwrap();
    for i in 0..20 {
        let home = s
            .channel(&format!("기획 {i}"), &[s.lead.id, s.member.id])
            .await;
        let numbers: Vec<i64> = sqlx::query_scalar(
            "INSERT INTO work_item(workspace_id,number,home_channel_id,title,assignee_member_id,
                requested_by_member_id,on_behalf_of_member_id,created_by_member_id,open_status)
             SELECT $1,0,$2,'안내문 '||n,$3,$3,$3,$3,'in_progress' FROM generate_series(1,2) n
             RETURNING number",
        )
        .bind(s.ws)
        .bind(home)
        .bind(s.lead.id)
        .fetch_all(&s.su)
        .await
        .unwrap();
        let req = confirm(&s, &s.lead, home, project, &numbers).await;
        let mut hold = s.su.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar(
            "SELECT pg_backend_pid() FROM membership WHERE channel_id=$1 AND member_id=$2 FOR UPDATE")
            .bind(home).bind(s.lead.id).fetch_one(&mut *hold).await.unwrap();
        let moving = s.call(&s.lead, Method::POST, PATH, req);
        let leaving = async {
            s.wait_for_a_lock_waiter().await;
            s.call(
                &s.member,
                Method::DELETE,
                &format!("/channels/{home}/members/me"),
                Value::Null,
            )
            .await
        };
        let release = async {
            // 임의로 자는 대신, 나가기 → 옮기기 → 이 시험의 거래 순으로 기다릴 때 풀어요.
            loop {
                let waiting: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_stat_activity b
                     ON a.pid=ANY(pg_blocking_pids(b.pid)) WHERE $1=ANY(pg_blocking_pids(a.pid)))",
                )
                .bind(pid)
                .fetch_one(&s.su)
                .await
                .unwrap();
                if waiting {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            hold.rollback().await.unwrap();
        };
        let (moved, left, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(moving, leaving, release)
        })
        .await
        .expect("나가기와 옮기기가 끝나지 않았어요");
        assert_eq!(moved, (200, json!({"movedNumbers":numbers})), "{i}회");
        assert!((200..300).contains(&left.0), "{i}회 {left:?}");
        let counts: (i64,i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM membership WHERE channel_id=$1 AND member_id=$2 AND left_at IS NULL),
                    (SELECT count(*) FROM work_item WHERE origin_channel_id=$1 AND project_id=$3)")
            .bind(home).bind(s.member.id).bind(project).fetch_one(&s.su).await.unwrap();
        assert_eq!(counts, (0, 2));
    }
    let after: i64 = sqlx::query_scalar(deadlocks)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert_eq!(after - before, 0, "40P01");
}
