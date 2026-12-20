//! DB-backed conformance for privacy-preserving mention re-notification
//! (ADR-0199 증보 3, #7508 A1).
//!
//! Real Axum router on an isolated PostgreSQL as `momo_app` (NOBYPASSRLS).
//! `#[ignore]` — run by the planner against an isolated PG instance:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -j 4 -p momo-server --test mention_renotify_pg \
//!   -- --ignored --test-threads=1
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `ac1_eligibility_positive_and_negative_controls` | relax any R1 rule (DM, archived, quote, reply, edit, multi-mention, agent, self, group, unresolved `@`, non-author, non-member, dev/agent token, unknown body field) |
//! | `ac2_exact_age_boundaries_idempotency_and_concurrency` | flip `<=`/`>` at 24h or 7d, drop `pg_advisory_xact_lock`, break `client_request_id` replay/conflict, or leak quota across workspaces |
//! | `ac3_read_privacy_indistinguishability_and_write_table_isolation` | make write path read `read_state`/`inbox_item`/`notification_*`/`push_token`, branch response/quota/audit on recipient read or mute state, or emit outbox/message/reminder |
//! | `ac4_recipient_only_inbox_projection_filters_latest_one_and_explain` | expose to non-recipient/dev-token/continuation page, drop any R3 filter, mutate `items`/`unreadCount`, break missing-cursor default, or lose index scan on `mention_renotify_request_target_created_idx` |
//! | `ac5_rls_force_append_only_and_cross_tenant_isolation` | weaken `ws_isolation` FORCE RLS, allow cross-tenant read/insert, or allow `UPDATE` on `mention_renotify_request` |

mod common;

use chrono::{DateTime, Utc};
use momo_auth::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_FIXED_POLICY};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::{
    request_mention_renotify_in_tx, MentionRenotifyOutcome, LATEST_VALID_MENTION_RENOTIFY_SQL,
};
use momo_server::{AppState, RealtimeAdvert};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "mention-renotify-conformance-secret";
const TEST_PASSWORD: &str = "mention-renotify-test-password";

#[derive(Clone)]
struct Human {
    id: Uuid,
    handle: String,
    token: String,
}

struct World {
    http: reqwest::Client,
    base: String,
    su: PgPool,
    app: PgPool,
    ws: Uuid,
}

async fn world() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("renotify-{ws}"))
        .execute(&su)
        .await
        .expect("seed workspace");
    let base = common::serve_state(AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        RealtimeAdvert::SameOrigin,
    ))
    .await;
    World {
        http: reqwest::Client::new(),
        base,
        su,
        app,
        ws,
    }
}

impl World {
    async fn extra_workspace(&self) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(format!("renotify-other-{ws}"))
            .execute(&self.su)
            .await
            .expect("seed extra workspace");
        ws
    }

    async fn human_with_role(&self, ws: Uuid, prefix: &str, role: &str) -> Human {
        let id = Uuid::new_v4();
        let handle = format!("{prefix}{}", &id.simple().to_string()[..6]);
        let email = format!("{id}@renotify.test");
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(format!("User {handle}"))
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
             VALUES ($1, $2, $3, true, momo_password_hash($4))",
        )
        .bind(id)
        .bind(ws)
        .bind(&email)
        .bind(TEST_PASSWORD)
        .execute(&self.su)
        .await
        .expect("human");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("workspace_membership");
        let resp = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({
                "email": email,
                "password": TEST_PASSWORD,
                "workspace": ws.to_string()
            }))
            .send()
            .await
            .expect("login");
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.expect("login json");
        Human {
            id,
            handle,
            token: body["accessToken"]
                .as_str()
                .expect("accessToken")
                .to_string(),
        }
    }

    async fn human(&self, prefix: &str) -> Human {
        self.human_with_role(self.ws, prefix, "member").await
    }

    async fn admin(&self, prefix: &str) -> Human {
        self.human_with_role(self.ws, prefix, "admin").await
    }

    async fn agent(&self, ws: Uuid, prefix: &str) -> (Uuid, String, String) {
        let id = Uuid::new_v4();
        let handle = format!("{prefix}{}", &id.simple().to_string()[..6]);
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'agent', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(format!("Agent {handle}"))
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("agent member");
        let raw_token = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        sqlx::query(
            "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
             VALUES ($1, 'agent_bearer', $2, digest($3, 'sha256'), ARRAY['messages:read', 'messages:write'], 'renotify-test')",
        )
        .bind(ws)
        .bind(id)
        .bind(&raw_token)
        .execute(&self.su)
        .await
        .expect("agent bearer");
        (id, handle, raw_token)
    }

    async fn dev_token(&self, ws: Uuid, member: Uuid, scopes: &[&str]) -> String {
        let card = NewDevCard {
            label: "renotify-dev".to_string(),
            tool: DevTool::Cli,
            scopes: scopes.iter().map(|s| (*s).to_string()).collect(),
            channel_ids: None,
            expires_in_days: 7,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("dev card tx")
        .expect("issue dev card");
        issued.secret
    }

    async fn channel(&self, ws: Uuid, kind: &str, members: &[Uuid]) -> Uuid {
        let ch = Uuid::new_v4();
        let dm_key = (kind == "dm").then(|| ch.to_string());
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
             VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
        )
        .bind(ch)
        .bind(ws)
        .bind(kind)
        .bind((kind != "dm").then(|| format!("ch-{}", &ch.simple().to_string()[..8])))
        .bind(dm_key)
        .bind(members[0])
        .execute(&self.su)
        .await
        .expect("channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(ch)
        .bind(ws)
        .execute(&self.su)
        .await
        .expect("channel_seq");
        for m in members {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(ws)
            .bind(ch)
            .bind(m)
            .execute(&self.su)
            .await
            .expect("membership");
        }
        ch
    }

    /// Send a real message through the REST API so server-owned `mention_member_ids`,
    /// `inbox_item`, and `read_state` triggers run identically to production.
    async fn send_message(&self, ws: Uuid, ch: Uuid, sender: &Human, body: &str) -> (Uuid, i64) {
        self.send_message_full(
            ws,
            ch,
            sender,
            json!({ "clientMsgId": Uuid::new_v4(), "body": body }),
        )
        .await
    }

    async fn send_message_full(
        &self,
        ws: Uuid,
        ch: Uuid,
        sender: &Human,
        mut payload: Value,
    ) -> (Uuid, i64) {
        if payload.get("clientMsgId").is_none() {
            payload["clientMsgId"] = json!(Uuid::new_v4());
        }
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/channels/{ch}/messages",
                self.base
            ))
            .bearer_auth(&sender.token)
            .json(&payload)
            .send()
            .await
            .expect("send message");
        let status = resp.status();
        let text = resp.text().await.expect("send text");
        assert_eq!(status, 201, "send message failed: {text}");
        let json: Value = serde_json::from_str(&text).expect("send json");
        let msg = &json;
        let id = Uuid::parse_str(msg["id"].as_str().expect("id")).expect("uuid");
        let seq = msg["seq"].as_i64().expect("seq");
        (id, seq)
    }

    /// Shift a message's `created_at` (and corresponding `inbox_item.created_at`) back by `interval`.
    async fn age_message(&self, msg_id: Uuid, age_interval: &str) {
        let mut tx = self.su.begin().await.expect("begin");
        sqlx::query("SET LOCAL session_replication_role = replica")
            .execute(&mut *tx)
            .await
            .expect("replica");
        sqlx::query(&format!(
            "UPDATE message SET created_at = now() - interval '{age_interval}' WHERE id = $1"
        ))
        .bind(msg_id)
        .execute(&mut *tx)
        .await
        .expect("age message");
        sqlx::query(&format!(
            "UPDATE inbox_item SET created_at = now() - interval '{age_interval}' WHERE message_id = $1"
        ))
        .bind(msg_id)
        .execute(&mut *tx)
        .await
        .expect("age inbox_item");
        tx.commit().await.expect("commit");
    }

    async fn post_renotify(
        &self,
        ws: Uuid,
        msg_id: Uuid,
        token: &str,
        body: Value,
    ) -> (u16, Option<String>, Value) {
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/messages/{msg_id}/mention-renotify",
                self.base
            ))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .expect("post renotify");
        let status = resp.status().as_u16();
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let json: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        (status, retry_after, json)
    }

    async fn get_inbox(&self, ws: Uuid, token: &str, query: &str) -> (u16, Value) {
        let url = if query.is_empty() {
            format!("{}/v1/workspaces/{ws}/inbox", self.base)
        } else {
            format!("{}/v1/workspaces/{ws}/inbox?{query}", self.base)
        };
        let resp = self
            .http
            .get(url)
            .bearer_auth(token)
            .send()
            .await
            .expect("get inbox");
        let status = resp.status().as_u16();
        let json: Value = resp.json().await.expect("inbox json");
        (status, json)
    }
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn ac1_eligibility_positive_and_negative_controls() {
    let _guard = test_lock().await;
    let w = world().await;

    let sender = w.human("sender").await;
    let target = w.human("target").await;
    let other = w.human("other").await;
    let admin = w.admin("admin").await;
    let outsider = w.human("outsider").await;
    let (agent_id, agent_handle, agent_token) = w.agent(w.ws, "bot").await;

    let pub_ch = w
        .channel(
            w.ws,
            "public",
            &[sender.id, target.id, other.id, admin.id, agent_id],
        )
        .await;
    let priv_ch = w.channel(w.ws, "private", &[sender.id, target.id]).await;
    let dm_ch = w.channel(w.ws, "dm", &[sender.id, target.id]).await;
    let gdm_ch = w
        .channel(w.ws, "dm", &[sender.id, target.id, other.id])
        .await;
    let arch_ch = w.channel(w.ws, "public", &[sender.id, target.id]).await;

    // Positive controls: public + private + email beside single mention.
    let (ok_pub, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} 확인해 주세요", target.handle),
        )
        .await;
    w.age_message(ok_pub, "25 hours").await;

    let (ok_priv, _) = w
        .send_message(
            w.ws,
            priv_ch,
            &sender,
            &format!("@{} 문의는 support@example.com 으로 주세요", target.handle),
        )
        .await;
    w.age_message(ok_priv, "30 hours").await;

    let (s, _, b) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 202, "public eligible message must succeed: {b}");
    assert_eq!(b["status"], "accepted");
    assert_eq!(b["messageId"], ok_pub.to_string());
    let req_at: DateTime<Utc> = b["requestedAt"].as_str().unwrap().parse().unwrap();
    let exp_at: DateTime<Utc> = b["expiresAt"].as_str().unwrap().parse().unwrap();
    assert_eq!(exp_at - req_at, chrono::Duration::hours(24));

    let (s, _, b) = w
        .post_renotify(
            w.ws,
            ok_priv,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(
        s, 202,
        "private eligible message with email must succeed: {b}"
    );

    // Bad body / unknown field -> 400 invalid_request.
    let (s, _, b) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4(), "targetMemberId": target.id}),
        )
        .await;
    assert_eq!(s, 400);
    assert_eq!(b["error"]["code"], "invalid_request");

    // Auth / permission refusals.
    let (s, _, b) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &admin.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 403, "non-author admin must be refused: {b}");
    assert_eq!(b["error"]["code"], "forbidden");

    let (s_out, _, b_out) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &outsider.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    let (s_miss, _, b_miss) = w
        .post_renotify(
            w.ws,
            Uuid::new_v4(),
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s_out, 404);
    assert_eq!(s_miss, 404);
    assert_eq!(b_out["error"]["code"], "message_not_found");
    assert_eq!(b_miss["error"]["code"], "message_not_found");

    // Agent bearer and developer token -> 403.
    let (s, _, _) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &agent_token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 403, "agent bearer must be refused");

    let dev_tok = w
        .dev_token(
            w.ws,
            admin.id,
            &[
                "dev:identity",
                "dev:channels:read",
                "dev:messages:read",
                "dev:messages:write",
                "dev:inbox:read",
            ],
        )
        .await;
    let (s, _, _) = w
        .post_renotify(
            w.ws,
            ok_pub,
            &dev_tok,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 403, "developer token must be refused");

    // Ineligible message cases -> all 409 renotify_ineligible (and deleted -> 404).
    let (dm_msg, _) = w
        .send_message(w.ws, dm_ch, &sender, &format!("@{} dm", target.handle))
        .await;
    w.age_message(dm_msg, "25 hours").await;

    let (gdm_msg, _) = w
        .send_message(
            w.ws,
            gdm_ch,
            &sender,
            &format!("@{} group dm", target.handle),
        )
        .await;
    w.age_message(gdm_msg, "25 hours").await;

    let (arch_msg, _) = w
        .send_message(
            w.ws,
            arch_ch,
            &sender,
            &format!("@{} archived", target.handle),
        )
        .await;
    w.age_message(arch_msg, "25 hours").await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(arch_ch)
        .execute(&w.su)
        .await
        .expect("archive");

    let (quote_msg, _) = w
        .send_message_full(
            w.ws,
            pub_ch,
            &sender,
            json!({"body": format!("@{} quoted", target.handle), "replyToId": ok_pub}),
        )
        .await;
    w.age_message(quote_msg, "25 hours").await;

    let (reply_msg, _) = w
        .send_message_full(
            w.ws,
            pub_ch,
            &sender,
            json!({"body": format!("@{} thread reply", target.handle), "rootId": ok_pub}),
        )
        .await;
    w.age_message(reply_msg, "25 hours").await;

    let (edited_msg, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} will edit", target.handle),
        )
        .await;
    let edit_resp = w
        .http
        .patch(format!(
            "{}/v1/workspaces/{}/messages/{edited_msg}",
            w.base, w.ws
        ))
        .bearer_auth(&sender.token)
        .json(&json!({"body": format!("@{} edited", target.handle)}))
        .send()
        .await
        .expect("edit");
    assert_eq!(edit_resp.status(), 200);
    w.age_message(edited_msg, "25 hours").await;

    let (self_msg, _) = w
        .send_message(w.ws, pub_ch, &sender, &format!("@{} self", sender.handle))
        .await;
    w.age_message(self_msg, "25 hours").await;

    let (two_humans, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} @{} two", target.handle, other.handle),
        )
        .await;
    w.age_message(two_humans, "25 hours").await;

    let (human_plus_agent, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} @{} mixed", target.handle, agent_handle),
        )
        .await;
    w.age_message(human_plus_agent, "25 hours").await;

    let (agent_only, _) = w
        .send_message(w.ws, pub_ch, &sender, &format!("@{agent_handle} bot"))
        .await;
    w.age_message(agent_only, "25 hours").await;

    let (group_msg, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} @channel broadcast", target.handle),
        )
        .await;
    w.age_message(group_msg, "25 hours").await;

    let (unresolved_msg, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} @없는유령 확인", target.handle),
        )
        .await;
    w.age_message(unresolved_msg, "25 hours").await;

    for (label, msg_id) in [
        ("1:1 DM", dm_msg),
        ("group DM", gdm_msg),
        ("archived channel", arch_msg),
        ("quote reply", quote_msg),
        ("thread reply", reply_msg),
        ("edited message", edited_msg),
        ("self mention", self_msg),
        ("two humans", two_humans),
        ("human + agent", human_plus_agent),
        ("agent only", agent_only),
        ("group mention", group_msg),
        ("unresolved @ token", unresolved_msg),
    ] {
        let (s, _, b) = w
            .post_renotify(
                w.ws,
                msg_id,
                &sender.token,
                json!({"clientRequestId": Uuid::new_v4()}),
            )
            .await;
        assert_eq!(s, 409, "{label} must be 409: {b}");
        assert_eq!(
            b["error"]["code"], "renotify_ineligible",
            "{label} code mismatch: {b}"
        );
    }

    // Deleted message -> 404 message_not_found.
    let (del_msg, _) = w
        .send_message(
            w.ws,
            pub_ch,
            &sender,
            &format!("@{} delete me", target.handle),
        )
        .await;
    w.age_message(del_msg, "25 hours").await;
    let del_resp = w
        .http
        .delete(format!(
            "{}/v1/workspaces/{}/messages/{del_msg}",
            w.base, w.ws
        ))
        .bearer_auth(&sender.token)
        .send()
        .await
        .expect("delete");
    assert_eq!(del_resp.status(), 200);
    let (s, _, b) = w
        .post_renotify(
            w.ws,
            del_msg,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 404);
    assert_eq!(b["error"]["code"], "message_not_found");
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn ac2_exact_age_boundaries_idempotency_and_concurrency() {
    let _guard = test_lock().await;
    let w = world().await;

    let sender = w.human("age_sender").await;
    let target = w.human("age_target").await;
    let ch = w.channel(w.ws, "public", &[sender.id, target.id]).await;

    // 1. Exact DB now() boundary checks inside a single transaction (zero clock drift).
    let (m_b24, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} b24", target.handle))
        .await;
    let (m_e24, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} e24", target.handle))
        .await;
    let (m_b7d, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} b7d", target.handle))
        .await;
    let (m_e7d, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} e7d", target.handle))
        .await;

    let mut tx = w.su.begin().await.expect("tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE message SET created_at = now() - interval '24 hours' + interval '1 microsecond' WHERE id = $1")
        .bind(m_b24).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE message SET created_at = now() - interval '24 hours' WHERE id = $1")
        .bind(m_e24)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE message SET created_at = now() - interval '7 days' + interval '1 microsecond' WHERE id = $1")
        .bind(m_b7d).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE message SET created_at = now() - interval '7 days' WHERE id = $1")
        .bind(m_e7d)
        .execute(&mut *tx)
        .await
        .unwrap();

    assert_eq!(
        request_mention_renotify_in_tx(&mut tx, w.ws, sender.id, m_b24, Uuid::new_v4())
            .await
            .unwrap(),
        MentionRenotifyOutcome::Ineligible,
        "24h - 1us must be rejected"
    );
    assert!(
        matches!(
            request_mention_renotify_in_tx(&mut tx, w.ws, sender.id, m_e24, Uuid::new_v4())
                .await
                .unwrap(),
            MentionRenotifyOutcome::Accepted(_)
        ),
        "exact 24h must be accepted"
    );
    assert!(
        matches!(
            request_mention_renotify_in_tx(&mut tx, w.ws, sender.id, m_b7d, Uuid::new_v4())
                .await
                .unwrap(),
            MentionRenotifyOutcome::Accepted(_)
        ),
        "7d - 1us must be accepted"
    );
    assert_eq!(
        request_mention_renotify_in_tx(&mut tx, w.ws, sender.id, m_e7d, Uuid::new_v4())
            .await
            .unwrap(),
        MentionRenotifyOutcome::Ineligible,
        "exact 7d must be rejected"
    );
    tx.rollback().await.expect("rollback boundary tx");

    // 2. Concurrent duplicate requests on the same message -> strictly 1x 202 and 1x 409.
    let (m_dup, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} dup", target.handle))
        .await;
    w.age_message(m_dup, "25 hours").await;
    let key_a = Uuid::new_v4();
    let key_b = Uuid::new_v4();
    let (r1, r2) = tokio::join!(
        w.post_renotify(
            w.ws,
            m_dup,
            &sender.token,
            json!({"clientRequestId": key_a})
        ),
        w.post_renotify(
            w.ws,
            m_dup,
            &sender.token,
            json!({"clientRequestId": key_b})
        ),
    );
    let mut statuses = [r1.0, r2.0];
    statuses.sort();
    assert_eq!(statuses, [202, 409], "r1={r1:?} r2={r2:?}");
    let winner_key = if r1.0 == 202 { key_a } else { key_b };
    let winner_body = if r1.0 == 202 { r1.2 } else { r2.2 };

    // Same key retry -> idempotent 202 (same timestamps, does NOT consume extra quota or audit).
    let (s_replay, _, b_replay) = w
        .post_renotify(
            w.ws,
            m_dup,
            &sender.token,
            json!({"clientRequestId": winner_key}),
        )
        .await;
    assert_eq!(s_replay, 202);
    assert_eq!(b_replay, winner_body);

    // Same key on a DIFFERENT message -> 409 request_id_conflict.
    let (m_conflict, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} conflict", target.handle))
        .await;
    w.age_message(m_conflict, "25 hours").await;
    let (s_conf, _, b_conf) = w
        .post_renotify(
            w.ws,
            m_conflict,
            &sender.token,
            json!({"clientRequestId": winner_key}),
        )
        .await;
    assert_eq!(s_conf, 409);
    assert_eq!(b_conf["error"]["code"], "request_id_conflict");

    // 3. Four distinct eligible messages requested concurrently by a fresh requester ->
    //    strictly 3x 202 + 1x 429 (with Retry-After).
    let burst_sender = w.human("burst_sender").await;
    let burst_ch = w
        .channel(w.ws, "public", &[burst_sender.id, target.id])
        .await;
    let mut msgs = Vec::new();
    for i in 0..4 {
        let (mid, _) = w
            .send_message(
                w.ws,
                burst_ch,
                &burst_sender,
                &format!("@{} burst {i}", target.handle),
            )
            .await;
        w.age_message(mid, "25 hours").await;
        msgs.push(mid);
    }
    let (b0, b1, b2, b3) = tokio::join!(
        w.post_renotify(
            w.ws,
            msgs[0],
            &burst_sender.token,
            json!({"clientRequestId": Uuid::new_v4()})
        ),
        w.post_renotify(
            w.ws,
            msgs[1],
            &burst_sender.token,
            json!({"clientRequestId": Uuid::new_v4()})
        ),
        w.post_renotify(
            w.ws,
            msgs[2],
            &burst_sender.token,
            json!({"clientRequestId": Uuid::new_v4()})
        ),
        w.post_renotify(
            w.ws,
            msgs[3],
            &burst_sender.token,
            json!({"clientRequestId": Uuid::new_v4()})
        ),
    );
    let results = [b0, b1, b2, b3];
    let ok_count = results.iter().filter(|r| r.0 == 202).count();
    let limited: Vec<_> = results.iter().filter(|r| r.0 == 429).collect();
    assert_eq!(ok_count, 3, "expected 3 accepted: {results:?}");
    assert_eq!(limited.len(), 1, "expected 1 rate-limited: {results:?}");
    assert_eq!(limited[0].2["error"]["code"], "rate_limit_exceeded");
    let retry_after: u64 = limited[0]
        .1
        .as_deref()
        .expect("Retry-After header")
        .parse()
        .expect("u64");
    assert!((1..=86_400).contains(&retry_after));

    let row_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mention_renotify_request \
          WHERE workspace_id = $1 AND requester_member_id = $2",
    )
    .bind(w.ws)
    .bind(burst_sender.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(row_count, 3);
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn ac3_read_privacy_indistinguishability_and_write_table_isolation() {
    let _guard = test_lock().await;
    let w = world().await;

    let sender_a = w.human("priv_sa").await;
    let target_unread = w.human("priv_unread").await;
    let sender_b = w.human("priv_sb").await;
    let target_read_muted = w.human("priv_readmuted").await;

    let ch_a = w
        .channel(w.ws, "public", &[sender_a.id, target_unread.id])
        .await;
    let ch_b = w
        .channel(w.ws, "public", &[sender_b.id, target_read_muted.id])
        .await;

    let (msg_a, _) = w
        .send_message(
            w.ws,
            ch_a,
            &sender_a,
            &format!("@{} unread", target_unread.handle),
        )
        .await;
    let (msg_b, seq_b) = w
        .send_message(
            w.ws,
            ch_b,
            &sender_b,
            &format!("@{} read and muted", target_read_muted.handle),
        )
        .await;
    w.age_message(msg_a, "26 hours").await;
    w.age_message(msg_b, "26 hours").await;

    // Make target_read_muted have read the channel, muted the channel, turned DND on, and left!
    sqlx::query(
        "INSERT INTO read_state (workspace_id, channel_id, member_id, last_read_seq, last_read_at, mention_count) \
         VALUES ($1, $2, $3, $4, now(), 0) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET last_read_seq = EXCLUDED.last_read_seq",
    )
    .bind(w.ws).bind(ch_b).bind(target_read_muted.id).bind(seq_b)
    .execute(&w.su).await.unwrap();
    sqlx::query(
        "INSERT INTO notification_pref (workspace_id, member_id, channel_id, muted_until) \
         VALUES ($1, $2, $3, NULL)",
    )
    .bind(w.ws)
    .bind(target_read_muted.id)
    .bind(ch_b)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, dnd, dnd_until) \
         VALUES ($1, $2, true, NULL)",
    )
    .bind(w.ws)
    .bind(target_read_muted.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch_b)
        .bind(target_read_muted.id)
        .execute(&w.su)
        .await
        .unwrap();

    // Snapshot side-effect tables BEFORE both renotify calls.
    let before_outbox: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let before_messages: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let before_reminders: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message_reminder WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let before_seq_a: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch_a)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let before_seq_b: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch_b)
            .fetch_one(&w.su)
            .await
            .unwrap();

    let (sa, _, ba) = w
        .post_renotify(
            w.ws,
            msg_a,
            &sender_a.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    let (sb, _, bb) = w
        .post_renotify(
            w.ws,
            msg_b,
            &sender_b.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;

    assert_eq!(sa, 202);
    assert_eq!(sb, 202);
    assert_eq!(ba["status"], bb["status"]);
    let keys_a: Vec<&String> = ba.as_object().unwrap().keys().collect();
    let keys_b: Vec<&String> = bb.as_object().unwrap().keys().collect();
    assert_eq!(keys_a, keys_b, "response field set must be identical");

    // Zero side effects on outbox, messages, reminders, channel_seq.
    let after_outbox: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let after_messages: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let after_reminders: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message_reminder WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let after_seq_a: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch_a)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let after_seq_b: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch_b)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        before_outbox, after_outbox,
        "zero outbox/push/webhook events"
    );
    assert_eq!(before_messages, after_messages, "zero new messages");
    assert_eq!(before_reminders, after_reminders, "zero personal reminders");
    assert_eq!(before_seq_a, after_seq_a, "channel_seq A unchanged");
    assert_eq!(before_seq_b, after_seq_b, "channel_seq B unchanged");

    // Audit entries must have identical schema and contain zero recipient state.
    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'mention_renotify.requested' \
          ORDER BY created_at",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(audits.len(), 2);
    for detail in &audits {
        let obj = detail.as_object().unwrap();
        assert!(obj.contains_key("channelId"));
        assert!(obj.contains_key("messageId"));
        assert!(obj.contains_key("requestedAt"));
        assert!(!obj.contains_key("targetMemberId"));
        assert!(!obj.contains_key("delivered"));
        assert!(!obj.contains_key("suppressed"));
        assert!(!obj.contains_key("readAt"));
    }

    // Airtight DB-level proof (ADR-0199 A1 / R7 #3): execute request_mention_renotify_in_tx
    // under a restricted NOBYPASSRLS role with ZERO privileges on read_state, inbox_item,
    // notification_pref, notification_rule, push_token, outbox, message_reminder, channel_seq.
    let (msg_priv_check, _) = w
        .send_message(
            w.ws,
            ch_a,
            &sender_a,
            &format!("@{} blind write", target_unread.handle),
        )
        .await;
    w.age_message(msg_priv_check, "26 hours").await;

    let mut tx = w.su.begin().await.expect("begin restricted tx");
    let role_name = format!(
        "renotify_blind_{}",
        &Uuid::new_v4().simple().to_string()[..12]
    );
    sqlx::query(&format!(
        "CREATE ROLE {role_name} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(&format!("GRANT USAGE ON SCHEMA public TO {role_name}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    for tbl in [
        "member",
        "member_handle_alias",
        "message",
        "channel",
        "membership",
    ] {
        sqlx::query(&format!(
            "GRANT SELECT ON TABLE public.{tbl} TO {role_name}"
        ))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query(&format!(
        "GRANT SELECT, INSERT ON TABLE public.mention_renotify_request TO {role_name}"
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(&format!("SET LOCAL ROLE {role_name}"))
        .execute(&mut *tx)
        .await
        .unwrap();

    let blind_outcome = request_mention_renotify_in_tx(
        &mut tx,
        w.ws,
        sender_a.id,
        msg_priv_check,
        Uuid::new_v4(),
    )
    .await
    .expect("write path must succeed without ANY privilege on read_state/inbox_item/notification_*/push_token");
    assert!(matches!(blind_outcome, MentionRenotifyOutcome::Accepted(_)));
    tx.rollback().await.expect("rollback drops temp role");
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn ac4_recipient_only_inbox_projection_filters_latest_one_and_explain() {
    let _guard = test_lock().await;
    let w = world().await;

    let sender = w.human("inb_sender").await;
    let target = w.human("inb_target").await;
    let bystander = w.human("inb_other").await;
    let admin = w.admin("inb_admin").await;

    let ch = w
        .channel(
            w.ws,
            "public",
            &[sender.id, target.id, bystander.id, admin.id],
        )
        .await;

    let (m1, _) = w
        .send_message(w.ws, ch, &sender, &format!("@{} first", target.handle))
        .await;
    let (m2, seq2) = w
        .send_message(w.ws, ch, &sender, &format!("@{} second", target.handle))
        .await;
    w.age_message(m1, "30 hours").await;
    w.age_message(m2, "25 hours").await;

    // Delete target's read_state row to prove missing-cursor default (COALESCE = 0 < seq).
    sqlx::query(
        "DELETE FROM read_state WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(target.id)
    .execute(&w.su)
    .await
    .unwrap();

    // Baseline inbox page before renotify: items, nextCursor, unreadCount.
    let (s0, before_page) = w.get_inbox(w.ws, &target.token, "limit=1").await;
    assert_eq!(s0, 200);
    assert!(before_page.get("mentionRenotify").is_none());

    // Request renotify for m1 first, then m2 (so m2 is latest).
    let (s1, _, _) = w
        .post_renotify(
            w.ws,
            m1,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s1, 202);
    let (s2, _, _) = w
        .post_renotify(
            w.ws,
            m2,
            &sender.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s2, 202);

    // Recipient first page gets latest valid ONE (m2), while items/nextCursor/unreadCount stay unchanged!
    let (s, page) = w.get_inbox(w.ws, &target.token, "limit=1").await;
    assert_eq!(s, 200);
    assert_eq!(page["items"], before_page["items"]);
    assert_eq!(page["nextCursor"], before_page["nextCursor"]);
    assert_eq!(page["unreadCount"], before_page["unreadCount"]);
    assert_eq!(page["mentionRenotify"]["messageId"], m2.to_string());
    assert_eq!(page["mentionRenotify"]["channelId"], ch.to_string());
    assert_eq!(
        page["mentionRenotify"]["requesterMemberId"],
        sender.id.to_string()
    );
    let m2_inbox_id = page["mentionRenotify"]["inboxItemId"]
        .as_str()
        .unwrap()
        .to_string();

    // Continuation page omits mentionRenotify.
    let cursor = page["nextCursor"].as_str().expect("nextCursor");
    let (s, page2) = w
        .get_inbox(w.ws, &target.token, &format!("limit=1&cursor={cursor}"))
        .await;
    assert_eq!(s, 200);
    assert!(page2.get("mentionRenotify").is_none());

    // Developer token omits mentionRenotify.
    let target_dev = w
        .dev_token(w.ws, target.id, &["dev:identity", "dev:inbox:read"])
        .await;
    let (s, dev_page) = w.get_inbox(w.ws, &target_dev, "").await;
    assert_eq!(s, 200);
    assert!(dev_page.get("mentionRenotify").is_none());

    // Sender, bystander, and workspace admin NEVER see target's mentionRenotify.
    for other_tok in [&sender.token, &bystander.token, &admin.token] {
        let (s, p) = w.get_inbox(w.ws, other_tok, "").await;
        assert_eq!(s, 200);
        assert!(p.get("mentionRenotify").is_none());
    }

    // Channel mute without override hides even when muted=show; override shows it again.
    sqlx::query(
        "INSERT INTO notification_pref (workspace_id, member_id, channel_id, muted_until) \
         VALUES ($1, $2, $3, NULL)",
    )
    .bind(w.ws)
    .bind(target.id)
    .bind(ch)
    .execute(&w.su)
    .await
    .unwrap();
    let (_, muted_page) = w.get_inbox(w.ws, &target.token, "muted=show").await;
    assert!(
        muted_page.get("mentionRenotify").is_none(),
        "muted channel must suppress even with muted=show"
    );

    sqlx::query(
        "INSERT INTO notification_rule (workspace_id, member_id, dnd, mention_overrides_mute) \
         VALUES ($1, $2, false, true) \
         ON CONFLICT (workspace_id, member_id) DO UPDATE SET mention_overrides_mute = true",
    )
    .bind(w.ws)
    .bind(target.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (_, override_page) = w.get_inbox(w.ws, &target.token, "").await;
    assert_eq!(
        override_page["mentionRenotify"]["messageId"],
        m2.to_string()
    );

    // DND suppresses; expired DND allows.
    sqlx::query("UPDATE notification_rule SET dnd = true, dnd_until = NULL WHERE workspace_id = $1 AND member_id = $2")
        .bind(w.ws).bind(target.id).execute(&w.su).await.unwrap();
    let (_, dnd_page) = w.get_inbox(w.ws, &target.token, "").await;
    assert!(dnd_page.get("mentionRenotify").is_none());
    sqlx::query("UPDATE notification_rule SET dnd = true, dnd_until = now() - interval '1 minute' WHERE workspace_id = $1 AND member_id = $2")
        .bind(w.ws).bind(target.id).execute(&w.su).await.unwrap();
    let (_, dnd_expired_page) = w.get_inbox(w.ws, &target.token, "").await;
    assert_eq!(
        dnd_expired_page["mentionRenotify"]["messageId"],
        m2.to_string()
    );

    // kinds.mentionHuman: phone=false only -> still shown; BOTH phone=false & desktop=false -> hidden.
    sqlx::query("UPDATE notification_rule SET dnd = false, dnd_until = NULL, kinds = $3 WHERE workspace_id = $1 AND member_id = $2")
        .bind(w.ws).bind(target.id).bind(json!({"mentionHuman": {"phone": false}}))
        .execute(&w.su).await.unwrap();
    let (_, one_off) = w.get_inbox(w.ws, &target.token, "").await;
    assert_eq!(one_off["mentionRenotify"]["messageId"], m2.to_string());

    sqlx::query(
        "UPDATE notification_rule SET kinds = $3 WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(target.id)
    .bind(json!({"mentionHuman": {"phone": false, "desktop": false}}))
    .execute(&w.su)
    .await
    .unwrap();
    let (_, both_off) = w.get_inbox(w.ws, &target.token, "").await;
    assert!(both_off.get("mentionRenotify").is_none());

    // Clear mute + kinds suppression.
    sqlx::query("DELETE FROM notification_pref WHERE workspace_id = $1 AND member_id = $2")
        .bind(w.ws)
        .bind(target.id)
        .execute(&w.su)
        .await
        .unwrap();
    sqlx::query("DELETE FROM notification_rule WHERE workspace_id = $1 AND member_id = $2")
        .bind(w.ws)
        .bind(target.id)
        .execute(&w.su)
        .await
        .unwrap();

    // Reading m2's inbox item hides m2 and falls back to older valid m1!
    let read_resp = w
        .http
        .put(format!(
            "{}/v1/workspaces/{}/inbox/{m2_inbox_id}/read",
            w.base, w.ws
        ))
        .bearer_auth(&target.token)
        .send()
        .await
        .expect("read inbox item");
    assert_eq!(read_resp.status(), 200);
    let (_, fallback_page) = w.get_inbox(w.ws, &target.token, "").await;
    assert_eq!(
        fallback_page["mentionRenotify"]["messageId"],
        m1.to_string()
    );

    // Cursor-only hide: the channel cursor reaches seq2 while m1's inbox item is still
    // unread (read_at NULL) — only the `last_read_seq < m.seq` predicate can hide it.
    // Replica role keeps the read-marking triggers from touching the inbox item.
    let mut cursor_tx = w.su.begin().await.unwrap();
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *cursor_tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO read_state (workspace_id, channel_id, member_id, last_read_seq, last_read_at, mention_count) \
         VALUES ($1, $2, $3, $4, now(), 0) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET last_read_seq = EXCLUDED.last_read_seq",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(target.id)
    .bind(seq2)
    .execute(&mut *cursor_tx)
    .await
    .unwrap();
    cursor_tx.commit().await.unwrap();
    let m1_unread: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND message_id = $2 AND read_at IS NULL",
    )
    .bind(w.ws)
    .bind(m1)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        m1_unread, 1,
        "fixture: m1's inbox item must still be unread"
    );
    let (_, cursor_only) = w.get_inbox(w.ws, &target.token, "").await;
    assert!(
        cursor_only.get("mentionRenotify").is_none(),
        "cursor past the message must hide it even when the inbox item is unread: {cursor_only}"
    );

    // Advancing channel read cursor past seq2 hides m1 too.
    let rs_resp = w
        .http
        .put(format!(
            "{}/v1/workspaces/{}/channels/{ch}/read-state",
            w.base, w.ws
        ))
        .bearer_auth(&target.token)
        .json(&json!({"last_read_seq": seq2}))
        .send()
        .await
        .expect("put read-state");
    assert_eq!(rs_resp.status(), 200);
    let (_, after_cursor) = w.get_inbox(w.ws, &target.token, "").await;
    assert!(after_cursor.get("mentionRenotify").is_none());

    // EXPLAIN query plan verification (ADR-0199 A1): index mention_renotify_request_target_created_idx is usable & selected.
    let plan: Value = with_tenant_tx(&w.app, w.ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SET LOCAL enable_seqscan = off")
                .execute(&mut *conn)
                .await?;
            let explain_sql = format!("EXPLAIN (FORMAT JSON) {LATEST_VALID_MENTION_RENOTIFY_SQL}");
            let row = sqlx::query(&explain_sql)
                .bind(w.ws)
                .bind(target.id)
                .bind(false)
                .fetch_one(&mut *conn)
                .await?;
            let json_plan: Value = row.try_get(0)?;
            Ok::<_, DbError>(json_plan)
        })
    })
    .await
    .expect("explain");
    let plan_text = plan.to_string();
    assert!(
        plan_text.contains("mention_renotify_request_target_created_idx"),
        "expected recipient index in query plan: {plan_text}"
    );
}

#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn ac5_rls_force_append_only_and_cross_tenant_isolation() {
    let _guard = test_lock().await;
    let w = world().await;
    let ws_b = w.extra_workspace().await;

    let sender_a = w.human("rls_sa").await;
    let target_a = w.human("rls_ta").await;
    let ch_a = w.channel(w.ws, "public", &[sender_a.id, target_a.id]).await;
    let (msg_a, _) = w
        .send_message(
            w.ws,
            ch_a,
            &sender_a,
            &format!("@{} tenant a", target_a.handle),
        )
        .await;
    w.age_message(msg_a, "25 hours").await;

    let (s, _, _) = w
        .post_renotify(
            w.ws,
            msg_a,
            &sender_a.token,
            json!({"clientRequestId": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, 202);

    // 1. Cross-tenant SELECT as momo_app in ws_b sees 0 rows of ws_a.
    let cross_count: i64 = with_tenant_tx(&w.app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar(
                "SELECT count(*) FROM mention_renotify_request WHERE message_id = $1",
            )
            .bind(msg_a)
            .fetch_one(&mut *conn)
            .await
            .map_err(DbError::from)
        })
    })
    .await
    .expect("cross-tenant tx");
    assert_eq!(cross_count, 0, "other workspace must see 0 rows");

    // 2. Unbound app.workspace_id as momo_app sees 0 rows.
    let unbound_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mention_renotify_request WHERE message_id = $1")
            .bind(msg_a)
            .fetch_one(&w.app)
            .await
            .expect("unbound select");
    assert_eq!(unbound_count, 0, "unbound tenant GUC must see 0 rows");

    // 3. UPDATE is rejected for momo_app (no UPDATE privilege) AND rejected by append-only trigger for superuser.
    let app_update_err = with_tenant_tx(&w.app, w.ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE mention_renotify_request SET client_request_id = $1 WHERE message_id = $2",
            )
            .bind(Uuid::new_v4())
            .bind(msg_a)
            .execute(&mut *conn)
            .await
            .map_err(DbError::from)
        })
    })
    .await;
    assert!(app_update_err.is_err(), "momo_app UPDATE must fail");

    let su_update_err = sqlx::query(
        "UPDATE mention_renotify_request SET client_request_id = $1 WHERE message_id = $2",
    )
    .bind(Uuid::new_v4())
    .bind(msg_a)
    .execute(&w.su)
    .await;
    assert!(
        su_update_err.is_err(),
        "append-only BEFORE UPDATE trigger must reject even superuser UPDATE"
    );
}
