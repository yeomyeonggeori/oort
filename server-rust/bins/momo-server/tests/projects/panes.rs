//! ADR-0250 R3/R6 against a real server, with the API pool running as momo_app.
use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use momo_server::config::DeviceKeySettings;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use sha2::{Digest, Sha256};

async fn stage() -> Stage {
    Stage::with(|s| {
        s.with_projects_enabled(true)
            .with_project_panes_enabled(true)
            .with_device_keys(DeviceKeySettings {
                instance_id: Some("pane-test".into()),
                ..Default::default()
            })
    })
    .await
}

struct Host {
    id: Uuid,
    seed: [u8; 32],
}

impl Host {
    async fn new(s: &Stage, person: &Person) -> Self {
        let seed = Sha256::digest(Uuid::new_v4().as_bytes()).into();
        let public = ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .to_bytes();
        let body = s
            .ok(
                person,
                Method::POST,
                "/work-hosts",
                json!({"scope":"member","type":"workd",
            "displayName":"private host name","publicKey":BASE64.encode(public)}),
            )
            .await;
        let id = body["workHost"]["id"].as_str().unwrap().parse().unwrap();
        let host = Self { id, seed };
        host.online(s, true).await;
        host
    }

    async fn online(&self, s: &Stage, on: bool) {
        sqlx::query(
            "UPDATE work_host SET last_seen_at=CASE WHEN $2 THEN clock_timestamp() END WHERE id=$1",
        )
        .bind(self.id)
        .bind(on)
        .execute(&s.su)
        .await
        .unwrap();
    }

    fn request(&self, s: &Stage, suffix: &str, body: Value) -> reqwest::RequestBuilder {
        let path = format!("/v1/workspaces/{}/work-hosts/{}/{suffix}", s.ws, self.id);
        let method = if body.is_null() {
            Method::GET
        } else {
            Method::POST
        };
        let raw = if body.is_null() {
            vec![]
        } else {
            serde_json::to_vec(&body).unwrap()
        };
        let sent = chrono::Utc::now().timestamp_millis();
        let token = Uuid::new_v4();
        let bytes = momo_wire::request_payload(
            method.as_str(),
            &path,
            s.ws,
            self.id,
            sent,
            &momo_wire::sha256_hex(&raw),
            token,
        );
        let sig = momo_wire::signing::sign_base64(&self.seed, &bytes).unwrap();
        s.http
            .request(method, format!("{}{path}", s.base))
            .header("Authorization", format!("MomoHost {}", self.id))
            .header("X-Momo-Work-Host-Sent-At", sent.to_string())
            .header("X-Momo-Work-Host-Signature", sig)
            .header("X-Momo-Work-Host-Request-ID", token.to_string())
            .header("Content-Type", "application/json")
            .body(raw)
    }

    async fn call(&self, s: &Stage, suffix: &str, body: Value, want: u16) -> Value {
        let r = self.request(s, suffix, body).send().await.unwrap();
        let status = r.status().as_u16();
        let answer = r.text().await.unwrap();
        assert_eq!(status, want, "{suffix} {answer}");
        serde_json::from_str(&answer).unwrap_or(Value::Null)
    }

    async fn register(&self, s: &Stage, project: Option<Uuid>) -> (Uuid, Uuid) {
        let (id, g) = (Uuid::new_v4(), Uuid::new_v4());
        let body = json!({"paneId":id,"generation":g,"projectId":project,"tool":"codex",
            "label":"작업","hostAlias":"password=example"});
        let req = self.request(s, "panes", body.clone());
        let r = req.try_clone().unwrap().send().await.unwrap();
        assert_eq!(r.status(), 200, "{}", r.text().await.unwrap());
        assert_eq!(req.send().await.unwrap().status(), 401, "v2 replay");
        self.call(s, "panes", body, 200).await;
        (id, g)
    }

    async fn pending(&self, s: &Stage) -> Value {
        self.call(s, "pending-pane-stops", Value::Null, 200).await["stops"].clone()
    }
}

fn stop_request(g: Uuid) -> Value {
    json!({"clientRequestId":Uuid::new_v4(),"generation":g})
}

async fn list(s: &Stage, who: &Person) -> Value {
    s.ok(who, Method::GET, "/panes", Value::Null).await["panes"].clone()
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn owner_only_order_counts_and_indistinguishable_misses() {
    let s = stage().await;
    let project = s.project(&s.lead).await;
    s.add(&s.lead, &project, s.member.id).await;
    let host = Host::new(&s, &s.member).await;
    let lead = Host::new(&s, &s.lead).await;
    let first = lead.register(&s, None).await.0;
    let second = lead.register(&s, Some(id_of(&project))).await.0;
    let before = list(&s, &s.lead).await;
    assert_eq!(before[0]["id"], json!(second));
    assert_eq!(before[1]["id"], json!(first));
    let (pane, g) = host.register(&s, Some(id_of(&project))).await;
    assert_eq!(
        list(&s, &s.lead).await,
        before,
        "owner filter precedes ordering"
    );
    let own = list(&s, &s.member).await;
    assert_eq!(own.as_array().unwrap().len(), 1);
    assert_eq!(own[0]["hostAlias"], "••••");
    assert!(!own.to_string().contains("private host"));
    let subset = s
        .ok(
            &s.lead,
            Method::GET,
            &format!("{project}/panes"),
            Value::Null,
        )
        .await;
    assert_eq!(subset["panes"], json!([before[0]]));
    let stop = format!("/panes/{pane}/stop");
    for who in [&s.owner, &s.lead, &s.other] {
        let req = stop_request(g);
        let unknown = s
            .raw(
                &who.jwt,
                Method::POST,
                &format!("/panes/{}/stop", Uuid::new_v4()),
                req.clone(),
            )
            .await;
        assert_eq!(unknown.0, 404);
        assert_eq!(s.raw(&who.jwt, Method::POST, &stop, req).await, unknown);
    }
    assert_eq!(s.count("pane_stop").await, 0);
    for t in [
        agent_bearer(&s).await,
        developer_token(&s, s.member.id).await,
    ] {
        for (m, path, b) in [
            (Method::GET, "/panes", Value::Null),
            (Method::POST, &stop, stop_request(g)),
            (Method::GET, "/project-groups", Value::Null),
        ] {
            assert_eq!(s.raw(&t, m, path, b).await.0, 403);
        }
    }
    let frames: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox WHERE workspace_id=$1
        AND payload->'data'->>'type'='project_pane.changed' AND payload->'data'->'payload'->>'pane_id'=$2",
    )
    .bind(s.ws)
    .bind(pane.to_string())
    .fetch_all(&s.su)
    .await
    .unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(
        frames[0]["channel"],
        momo_messaging::read_state_channel(s.member.id)
    );
    assert_eq!(
        frames[0]["data"]["payload"],
        json!({"pane_id":pane,"version":1})
    );
    let elsewhere = seed_workspace(&s.su).await;
    let mut tx = s.app_tx(elsewhere).await;
    for name in [
        "project_group",
        "project_group_entry",
        "project_pane",
        "pane_stop",
    ] {
        let n: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM {name} WHERE workspace_id=$1"
        ))
        .bind(s.ws)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(n, 0);
        for role in ["momo_worker", "momo_notifier", "momo_relay"] {
            let can: bool = sqlx::query_scalar("SELECT has_table_privilege($1,$2,'SELECT')")
                .bind(role)
                .bind(name)
                .fetch_one(&s.su)
                .await
                .unwrap();
            assert!(!can, "{role} {name}");
        }
    }
    tx.rollback().await.unwrap();
    // Both people have a seat. Pairing a valid host with the other owner still fails.
    let wrong_owner = sqlx::query(
        "INSERT INTO project_pane(workspace_id,id,project_id,owner_id,host_id,generation,tool,label,host_alias)
         VALUES($1,uuidv7(),$2,$3,$4,uuidv7(),'shell','작업','맥')",
    )
    .bind(s.ws)
    .bind(id_of(&project))
    .bind(s.lead.id)
    .bind(host.id)
    .execute(&s.su)
    .await
    .unwrap_err();
    assert_eq!(
        wrong_owner.as_database_error().unwrap().code().as_deref(),
        Some("23503")
    );
    for assignment in ["project_id=NULL", "generation=uuidv7()", "host_id=uuidv7()"] {
        let err = sqlx::query(&format!("UPDATE project_pane SET {assignment} WHERE id=$1"))
            .bind(pane)
            .execute(&s.su)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514")
        );
    }
    s.workspace_role(s.member.id, "guest").await;
    s.refused(&s.member, Method::GET, "/panes", Value::Null, 404)
        .await;
    s.refused(&s.member, Method::POST, &stop, stop_request(g), 404)
        .await;
    s.workspace_role(s.member.id, "member").await;
    assert_eq!(list(&s, &s.member).await, json!([]));
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn generation_and_online_are_required_before_queueing() {
    let s = stage().await;
    let h = Host::new(&s, &s.lead).await;
    let (id, g) = h.register(&s, None).await;
    let path = format!("/panes/{id}/stop");
    s.refused(
        &s.lead,
        Method::POST,
        &path,
        stop_request(Uuid::new_v4()),
        409,
    )
    .await;
    h.online(&s, false).await;
    s.refused(&s.lead, Method::POST, &path, stop_request(g), 409)
        .await;
    assert_eq!(s.count("pane_stop").await, 0);
    assert_eq!(list(&s, &s.lead).await[0]["state"], "running");
    let mut req = stop_request(g);
    req["humanSignature"] = Value::Null;
    s.refused(&s.lead, Method::POST, &path, req, 400).await;
    for label in ["a/b", "account@host", "bad\nname", &"x".repeat(81)] {
        h.call(&s, "panes", json!({"paneId":Uuid::new_v4(),"generation":g,"tool":"shell","label":label,"hostAlias":"Mac"}), 400)
            .await;
    }
    h.call(
        &s,
        "panes",
        json!({"paneId":id,"generation":g,"tool":"shell","label":"ok","hostAlias":"Mac","env":{}}),
        400,
    )
    .await;
    sqlx::query("UPDATE work_host SET revoked_at=now() WHERE id=$1")
        .bind(h.id)
        .execute(&s.su)
        .await
        .unwrap();
    h.call(&s, "pending-pane-stops", Value::Null, 401).await;
    h.call(
        &s,
        &format!("panes/{id}/state"),
        json!({"generation":g,"state":"ended"}),
        401,
    )
    .await;
    assert_eq!(list(&s, &s.lead).await, json!([]));
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn only_the_matching_signed_host_report_ends_a_run() {
    let s = stage().await;
    let h = Host::new(&s, &s.lead).await;
    let other = Host::new(&s, &s.lead).await;
    let (id, g) = h.register(&s, None).await;
    let path = format!("/panes/{id}/stop");
    let req = stop_request(g);
    let (a, b) = tokio::join!(
        s.ok(&s.lead, Method::POST, &path, req.clone()),
        s.ok(&s.lead, Method::POST, &path, req.clone())
    );
    assert_eq!(a, b);
    assert_eq!(
        list(&s, &s.lead).await[0]["state"],
        "stopping",
        "no completion before signed ack"
    );
    assert_eq!(s.ok(&s.lead, Method::POST, &path, stop_request(g)).await, a);
    assert_eq!(s.count("pane_stop").await, 1);
    assert_eq!(other.pending(&s).await, json!([]));
    let pending = h.pending(&s).await;
    assert_eq!(pending[0]["nonce"], a["nonce"]);
    assert_eq!(pending[0]["generation"], json!(g));
    let ack = format!("pane-stops/{}/ack", a["nonce"].as_str().unwrap());
    let body = json!({"paneId":id,"generation":g,"outcome":"ended"});
    other.call(&s, &ack, body.clone(), 404).await;
    h.call(
        &s,
        &ack,
        json!({"paneId":id,"generation":Uuid::new_v4(),"outcome":"ended"}),
        409,
    )
    .await;
    assert_eq!(list(&s, &s.lead).await[0]["state"], "stopping");
    h.call(&s, &ack, body.clone(), 200).await;
    h.call(&s, &ack, body, 200).await;
    assert_eq!(s.ok(&s.lead, Method::POST, &path, req).await, a);
    assert_eq!(list(&s, &s.lead).await, json!([]));
    let ended: bool = sqlx::query_scalar("SELECT state='ended' AND label IS NULL AND host_alias IS NULL AND ended_at IS NOT NULL FROM project_pane WHERE id=$1")
        .bind(id)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert!(ended);
    assert_eq!(h.pending(&s).await, json!([]));
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn expiry_is_not_completion_and_never_requeues() {
    let s = stage().await;
    let h = Host::new(&s, &s.lead).await;
    let (id, g) = h.register(&s, None).await;
    let path = format!("/panes/{id}/stop");
    let req = stop_request(g);
    let receipt = s.ok(&s.lead, Method::POST, &path, req.clone()).await;
    let second = stop_request(g);
    assert_eq!(
        s.ok(&s.lead, Method::POST, &path, second.clone()).await,
        receipt
    );
    let state = format!("panes/{id}/state");
    let live = json!({"generation":g,"state":"running"});
    h.call(&s, &state, live.clone(), 200).await;
    assert_eq!(list(&s, &s.lead).await[0]["state"], "stopping");
    let life: f64 = sqlx::query_scalar(
        "UPDATE pane_stop SET expires_at=expires_at-interval '31 seconds',
        issued_at=issued_at-interval '31 seconds' WHERE pane_id=$1 RETURNING extract(epoch FROM expires_at-issued_at)::float8",
    )
    .bind(id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(life, 30.0);
    assert_eq!(h.pending(&s).await, json!([]));
    h.call(
        &s,
        &format!("pane-stops/{}/ack", receipt["nonce"].as_str().unwrap()),
        json!({"paneId":id,"generation":g,"outcome":"ended"}),
        409,
    )
    .await;
    assert_eq!(list(&s, &s.lead).await[0]["state"], "checking");
    h.call(&s, &state, live, 200).await;
    assert_eq!(list(&s, &s.lead).await[0]["state"], "running");
    // The fixture moved both timestamps back 31s. Neither tap can renew the receipt.
    let shifted = json!({"nonce":receipt["nonce"],"expiresAtMs":receipt["expiresAtMs"].as_i64().unwrap()-31_000});
    for retry in [req, second] {
        assert_eq!(s.ok(&s.lead, Method::POST, &path, retry).await, shifted);
    }
    assert_eq!(h.pending(&s).await, json!([]));
    h.call(&s, &state, json!({"generation":g,"state":"ended"}), 200)
        .await;
    assert_eq!(list(&s, &s.lead).await, json!([]));
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn personal_project_is_closed_and_groups_are_private() {
    let s = stage().await;
    let body = s
        .ok(
            &s.lead,
            Method::POST,
            "/projects",
            json!({"personal":true,"template":"writing","name":"개인"}),
        )
        .await;
    let id: Uuid = body["project"]["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(body["project"]["personalOwnerId"], json!(s.lead.id));
    for who in [s.member.id, s.agent] {
        s.refused(
            &s.lead,
            Method::POST,
            &format!("/projects/{id}/members"),
            json!({"memberId":who}),
            403,
        )
        .await;
        assert!(sqlx::query("INSERT INTO project_member(workspace_id,project_id,member_id,added_by_member_id) VALUES($1,$2,$3,$4)")
            .bind(s.ws)
            .bind(id)
            .bind(who)
            .bind(s.lead.id)
            .execute(&s.su)
            .await
            .is_err());
    }
    let err = sqlx::query("INSERT INTO project_channel(workspace_id,project_id,channel_id,linked_by_member_id) VALUES($1,$2,uuidv7(),$3)")
        .bind(s.ws)
        .bind(id)
        .bind(s.lead.id)
        .execute(&s.su)
        .await
        .unwrap_err();
    assert_eq!(
        err.as_database_error().unwrap().code().as_deref(),
        Some("23514")
    );
    s.refused(
        &s.owner,
        Method::GET,
        &format!("/projects/{id}/panes"),
        Value::Null,
        404,
    )
    .await;
    let req =
        json!({"clientRequestId":Uuid::new_v4(),"name":"내 묶음","position":2,"projectIds":[id]});
    let create = s
        .ok(&s.lead, Method::POST, "/project-groups", req.clone())
        .await;
    assert_eq!(
        s.ok(&s.lead, Method::POST, "/project-groups", req).await,
        create
    );
    let path = format!("/project-groups/{}", create["id"].as_str().unwrap());
    let edit = json!({"clientRequestId":Uuid::new_v4(),"collapsed":true});
    s.refused(&s.owner, Method::PATCH, &path, edit.clone(), 404)
        .await;
    s.ok(&s.lead, Method::PATCH, &path, edit).await;
    let groups = s
        .ok(&s.lead, Method::GET, "/project-groups", Value::Null)
        .await;
    assert_eq!(groups["groups"][0]["projectIds"], json!([id]));
    assert_eq!(groups["groups"][0]["collapsed"], true);
    assert_eq!(
        s.ok(&s.owner, Method::GET, "/project-groups", Value::Null)
            .await,
        json!({"groups":[]})
    );
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn a_supplied_proof_is_verified_at_request_and_delivery() {
    use momo_wire::project_pane::{StopCommand, StopProof};
    let s = stage().await;
    let h = Host::new(&s, &s.lead).await;
    let (pane_id, generation) = h.register(&s, None).await;
    let key = SigningKey::from_slice(&Sha256::digest(Uuid::new_v4().as_bytes())).unwrap();
    let public = BASE64.encode(key.verifying_key().to_sec1_point(true).as_bytes());
    let registered = s
        .ok(
            &s.lead,
            Method::POST,
            "/device-keys",
            json!({"alg":"p256","publicKey":public,"platform":"macos","label":"Mac","currentPassword":TEST_PASSWORD}),
        )
        .await;
    let device_key_id = registered["deviceKey"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let issued = chrono::Utc::now().timestamp_millis();
    let nonce = Uuid::new_v4();
    let mut cmd = StopCommand {
        workspace_id: s.ws,
        owner_id: s.lead.id,
        project_id: None,
        host_id: h.id,
        pane_id,
        generation,
        client_request_id: Uuid::new_v4(),
        nonce,
        expires_at_ms: issued + 30_000,
        instance_id: Some("pane-test".into()),
        device_public_key: Some(public),
        human_signature: Some(StopProof {
            device_key_id,
            nonce,
            issued_at_ms: issued,
            expires_at_ms: issued + 30_000,
            signature: String::new(),
        }),
    };
    let bytes = cmd.signed_bytes().unwrap();
    assert_eq!(bytes.split(|b| *b == b'\n').count(), 17);
    let sig: Signature = key.sign(&bytes);
    cmd.human_signature.as_mut().unwrap().signature = BASE64.encode(sig.to_bytes());
    let path = format!("/panes/{pane_id}/stop");
    let mut null_signature = stop_request(generation);
    null_signature["humanSignature"] = Value::Null;
    s.refused(&s.lead, Method::POST, &path, null_signature, 400)
        .await;
    let mut request = json!({"generation":generation,"clientRequestId":Uuid::new_v4(),"humanSignature":cmd.human_signature});
    s.refused(&s.lead, Method::POST, &path, request.clone(), 403)
        .await;
    assert_eq!(s.count("pane_stop").await, 0);
    request["clientRequestId"] = json!(cmd.client_request_id);
    s.ok(&s.lead, Method::POST, &path, request.clone()).await;
    assert_eq!(h.pending(&s).await, json!([cmd]));
    sqlx::query(
        "UPDATE member_device_key SET revoked_at=now(), revoked_reason='logout' WHERE id=$1",
    )
    .bind(device_key_id)
    .execute(&s.su)
    .await
    .unwrap();
    assert_eq!(h.pending(&s).await, json!([]));
    s.refused(&s.lead, Method::POST, &path, request, 403).await;
}

#[tokio::test]
#[ignore = "needs PostgreSQL"]
async fn disabled_is_an_absent_route() {
    let s = Stage::new().await;
    let missing = s
        .raw(&s.lead.jwt, Method::GET, "/unknown", Value::Null)
        .await;
    assert_eq!(missing.0, 404);
    for (method, path) in [
        (Method::GET, "/panes"),
        (Method::GET, "/project-groups"),
        (Method::POST, "/project-groups"),
        (Method::PATCH, "/project-groups/1"),
        (Method::POST, "/panes/1/stop"),
        (Method::GET, "/projects/1/panes"),
        (Method::GET, "/work-hosts/1/pending-pane-stops"),
        (Method::POST, "/work-hosts/1/panes"),
        (Method::POST, "/work-hosts/1/panes/2/state"),
        (Method::POST, "/work-hosts/1/pane-stops/2/ack"),
    ] {
        assert_eq!(s.raw(&s.lead.jwt, method, path, Value::Null).await, missing);
    }
}
