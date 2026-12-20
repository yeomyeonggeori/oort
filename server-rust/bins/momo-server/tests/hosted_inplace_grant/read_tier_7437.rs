//! #7437 — ADR-0229 D1-5 · D1-6 · D3 · R25~R27 · R31: REST read doors for an agent credential
//! (`GET .../channels/{ch}/messages`, `GET .../channels/{ch}/messages/{root}/replies`,
//! `GET .../channels/{ch}/preview`, `GET .../inbox`, `GET .../channels/{ch}/attachments/{id}/content`)
//! and the hosted inbox's pre-pagination floor (`oort_inbox_read`), plus channel-leave revocation
//! so re-joining never revives an earlier tier or blocks direct-add with a chosen tier.
//!
//! | test | covers |
//! |---|---|
//! | `rest_read_doors_enforce_tiers_boundaries_forged_root_attachments_and_switch_7437` | AC 2 · 3 · 4 · 5 · 7 · 8 · 12: ①/②(1ms boundary + called thread before approval)/③, forged other-thread `rootId`, hidden-message quote stripping, attachment name/byte 0, `preview`/`inbox` 403, switch off parity, human & DM parity |
//! | `pagination_filters_before_slicing_across_history_replies_and_hosted_inbox_7437` | AC 6 · 7: limit 20 with 15 hidden + 10 visible interleaved → 10 returned, `hasMore = false` / `nextCursor = null` across history, replies, and `oort_inbox_read` |
//! | `channel_leave_revokes_read_grant_so_rejoin_cannot_revive_tier_or_block_direct_add_7437` | AC 9: ③ → remove member → re-add without tier = ① (old ③ not revived), remove → re-add with chosen tier succeeds (not blocked by `read_grant_already_exists`) |

use super::read_tier_6996::seed_call_run_6996;
use super::read_tier_7085::{set_tier_7085, start_server_7085};
use super::*;

use chrono::{DateTime, Duration, Utc};
use std::collections::BTreeSet;

async fn seed_generic_agent_bearer_7437(su: &PgPool, ws: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:read','messages:write']::text[], 'rest-read-7437')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed generic agent bearer");
    token
}

#[allow(clippy::too_many_arguments)]
async fn seed_message_body_7437(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
    created_at: DateTime<Utc>,
    root: Option<Uuid>,
    reply_to: Option<Uuid>,
    mention: Option<Uuid>,
) -> Uuid {
    let props = match mention {
        Some(member) => json!({"mention_member_ids": [member.to_string().to_uppercase()]}),
        None => json!({}),
    };
    sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, author_member_id, seq, body, \
            client_msg_id, hlc_ts, hlc_count, created_at, root_id, reply_to_id, props) \
         SELECT $1, $2, $3, COALESCE(max(seq), 0) + 1, $4, gen_random_uuid(), 1, 0, \
                $5, $6, $7, $8 \
           FROM message WHERE channel_id = $2 RETURNING id",
    )
    .bind(workspace)
    .bind(channel)
    .bind(author)
    .bind(body)
    .bind(created_at)
    .bind(root)
    .bind(reply_to)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed message with body")
}

async fn seed_attachment_7437(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    uploader: Uuid,
    message_id: Uuid,
    name: &str,
) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                 drive_file_id, name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text/plain', 16, 'complete') RETURNING id",
    )
    .bind(workspace)
    .bind(channel)
    .bind(uploader)
    .bind(message_id)
    .bind(format!("stub:{}", Uuid::new_v4()))
    .bind(name)
    .fetch_one(su)
    .await
    .expect("seed attachment")
}

async fn sync_channel_seq_7437(su: &PgPool, ws: Uuid) {
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE workspace_id = $1",
    )
    .bind(ws)
    .execute(su)
    .await
    .expect("sync channel_seq");
}

async fn rest_get_7437(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    path: &str,
) -> (u16, String) {
    let response = client
        .get(format!("{base}{path}"))
        .bearer_auth(bearer)
        .send()
        .await
        .expect("GET request");
    let status = response.status().as_u16();
    let body = response.text().await.expect("GET text");
    (status, body)
}

fn message_ids_from_json(body: &str) -> BTreeSet<Uuid> {
    let value: Value = serde_json::from_str(body).unwrap_or_else(|e| panic!("json: {e}: {body}"));
    value["messages"]
        .as_array()
        .unwrap_or_else(|| panic!("messages array missing: {value}"))
        .iter()
        .map(|m| Uuid::parse_str(m["id"].as_str().unwrap()).unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 + bootstrap_roles.sql (#7437)"]
async fn rest_read_doors_enforce_tiers_boundaries_forged_root_attachments_and_switch_7437() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let (ws, channel, owner, agent) = (f.workspace, f.home, f.owner.id, f.agent);
    let agent_bearer = seed_generic_agent_bearer_7437(&su, ws, agent).await;

    // A second channel where the agent is seated with zero calls, and a DM channel.
    let quiet_channel: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id, kind, name, created_by) \
         VALUES ($1, 'public', 'quiet-7437', $2) RETURNING id",
    )
    .bind(ws)
    .bind(owner)
    .fetch_one(&su)
    .await
    .expect("seed quiet channel");
    for member in [owner, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(quiet_channel)
        .bind(member)
        .execute(&su)
        .await
        .expect("seat in quiet channel");
    }
    let dm_channel: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id, kind, dm_key, created_by) \
         VALUES ($1, 'dm', $2, $3) RETURNING id",
    )
    .bind(ws)
    .bind(format!("dm-7437-{}", Uuid::new_v4().simple()))
    .bind(owner)
    .fetch_one(&su)
    .await
    .expect("seed dm channel");
    for member in [owner, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(dm_channel)
        .bind(member)
        .execute(&su)
        .await
        .expect("seat in dm");
    }

    let approved_at = Utc::now() - Duration::minutes(10);
    let at_ms = |delta_ms: i64| approved_at + Duration::milliseconds(delta_ms);

    let quiet_msg = seed_message_body_7437(
        &su,
        ws,
        quiet_channel,
        owner,
        "QUIET-7437-ONLY-PLAIN",
        at_ms(-5_000),
        None,
        None,
        None,
    )
    .await;
    let dm_msg_old = seed_message_body_7437(
        &su,
        ws,
        dm_channel,
        owner,
        "DM-7437-OLD",
        at_ms(-5_000),
        None,
        None,
        None,
    )
    .await;
    let dm_msg_new = seed_message_body_7437(
        &su,
        ws,
        dm_channel,
        owner,
        "DM-7437-NEW",
        at_ms(5_000),
        None,
        None,
        None,
    )
    .await;

    // Boundary pair for ②: 1ms before approved_at (hidden) vs 1ms after approved_at (visible).
    let before_plain = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "BEFORE-BOUNDARY-7437",
        at_ms(-1),
        None,
        None,
        None,
    )
    .await;
    let before_att = seed_attachment_7437(
        &su,
        ws,
        channel,
        owner,
        before_plain,
        "secret-before-7437.txt",
    )
    .await;

    // Another thread (no call for this agent) with one reply before and one reply after approval.
    let other_root = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "OTHER-ROOT-7437",
        at_ms(-3_000),
        None,
        None,
        None,
    )
    .await;
    let other_reply_before = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "OTHER-REPLY-BEFORE-7437",
        at_ms(-2_000),
        Some(other_root),
        None,
        None,
    )
    .await;
    let _other_att = seed_attachment_7437(
        &su,
        ws,
        channel,
        owner,
        other_reply_before,
        "secret-other-thread-7437.txt",
    )
    .await;
    let other_reply_after = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "OTHER-REPLY-AFTER-7437",
        at_ms(1_000),
        Some(other_root),
        None,
        None,
    )
    .await;

    // Called thread: human call + server-recorded run, created BEFORE approval.
    let called_root = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "CALLED-ROOT-7437",
        at_ms(-4_000),
        None,
        None,
        Some(agent),
    )
    .await;
    seed_call_run_6996(&su, ws, channel, agent, called_root).await;
    let called_reply_before = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "CALLED-REPLY-BEFORE-7437",
        at_ms(-3_500),
        Some(called_root),
        None,
        None,
    )
    .await;
    let _called_att = seed_attachment_7437(
        &su,
        ws,
        channel,
        owner,
        called_reply_before,
        "visible-called-7437.txt",
    )
    .await;

    // 1ms after approved_at, plus a post-approval message quoting `before_plain`.
    let after_boundary = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "AFTER-BOUNDARY-7437",
        at_ms(1),
        None,
        None,
        None,
    )
    .await;
    let after_quoting_before = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "AFTER-QUOTES-BEFORE-7437",
        at_ms(2_000),
        None,
        Some(before_plain),
        None,
    )
    .await;
    sync_channel_seq_7437(&su, ws).await;

    let all_channel = BTreeSet::from([
        before_plain,
        other_root,
        other_reply_before,
        other_reply_after,
        called_root,
        called_reply_before,
        after_boundary,
        after_quoting_before,
    ]);
    let tier1_ids = BTreeSet::from([called_root, called_reply_before]);
    let tier2_ids = BTreeSet::from([
        called_root,
        called_reply_before,
        other_reply_after,
        after_boundary,
        after_quoting_before,
    ]);

    let off = start_server_7085(momo_app_pool().await, false).await;
    let on = start_server_7085(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let history_path = format!("/v1/workspaces/{ws}/channels/{channel}/messages?limit=100");
    let quiet_history_path =
        format!("/v1/workspaces/{ws}/channels/{quiet_channel}/messages?limit=100");
    let called_replies_path =
        format!("/v1/workspaces/{ws}/channels/{channel}/messages/{called_root}/replies?limit=100");
    let other_replies_path =
        format!("/v1/workspaces/{ws}/channels/{channel}/messages/{other_root}/replies?limit=100");
    let preview_path = format!("/v1/workspaces/{ws}/channels/{channel}/preview");
    let inbox_path = format!("/v1/workspaces/{ws}/inbox");
    let att_content_path =
        format!("/v1/workspaces/{ws}/channels/{channel}/attachments/{before_att}/content");
    let dm_history_path = format!("/v1/workspaces/{ws}/channels/{dm_channel}/messages?limit=100");

    // 1. Switch OFF + no stored tier row: existing REST read parity preserved (AC 12).
    let (st, body_off) = rest_get_7437(&client, &off, &agent_bearer, &history_path).await;
    assert_eq!(st, 200, "switch off history: {body_off}");
    assert_eq!(message_ids_from_json(&body_off), all_channel);
    let (st, replies_off) = rest_get_7437(&client, &off, &agent_bearer, &other_replies_path).await;
    assert_eq!(st, 200, "switch off replies: {replies_off}");
    assert_eq!(
        message_ids_from_json(&replies_off),
        BTreeSet::from([other_reply_before, other_reply_after])
    );

    // 2. Switch ON + no stored tier row = ① (AC 3 · 5 · 7 · 8).
    let (st, body_on) = rest_get_7437(&client, &on, &agent_bearer, &history_path).await;
    assert_eq!(st, 200, "tier 1 history: {body_on}");
    assert_eq!(
        message_ids_from_json(&body_on),
        tier1_ids,
        "① history: only called thread"
    );
    assert!(
        !body_on.contains("secret-before-7437.txt")
            && !body_on.contains("secret-other-thread-7437.txt"),
        "① history hides attachments of hidden messages"
    );
    assert!(
        body_on.contains("visible-called-7437.txt"),
        "① history keeps attachment name of visible message"
    );

    // Channel with zero calls returns 0 messages under ①.
    let (st, quiet_on) = rest_get_7437(&client, &on, &agent_bearer, &quiet_history_path).await;
    assert_eq!(st, 200, "quiet channel ①: {quiet_on}");
    assert!(
        message_ids_from_json(&quiet_on).is_empty(),
        "① channel without calls must return 0 messages (never {quiet_msg})"
    );

    // Positive: called thread replies readable; Negative: forged other-thread rootId returns 0.
    let (st, called_rep) = rest_get_7437(&client, &on, &agent_bearer, &called_replies_path).await;
    assert_eq!(st, 200, "called replies ①: {called_rep}");
    assert_eq!(
        message_ids_from_json(&called_rep),
        BTreeSet::from([called_reply_before])
    );
    assert!(called_rep.contains("visible-called-7437.txt"));

    let (st, other_rep) = rest_get_7437(&client, &on, &agent_bearer, &other_replies_path).await;
    assert_eq!(st, 200, "other thread ①: {other_rep}");
    assert!(
        message_ids_from_json(&other_rep).is_empty(),
        "forged other thread rootId must yield 0 replies under ①"
    );
    assert!(!other_rep.contains("secret-other-thread-7437.txt"));

    // Preview, human inbox, and attachment bytes remain closed to agent bearer (0 content/bytes).
    for (label, path) in [
        ("preview", &preview_path),
        ("inbox", &inbox_path),
        ("attachment bytes", &att_content_path),
    ] {
        let (st, body) = rest_get_7437(&client, &on, &agent_bearer, path).await;
        assert_eq!(st, 403, "{label} must be refused to agent bearer: {body}");
        assert!(!body.contains("BEFORE-BOUNDARY-7437"));
        assert!(!body.contains("secret-before-7437.txt"));
    }

    // 3. ② (since_approved at `approved_at`): boundary pair + called thread before approval (AC 4).
    set_tier_7085(&su, &f, "since_approved", approved_at).await;
    let (st, body_t2) = rest_get_7437(&client, &on, &agent_bearer, &history_path).await;
    assert_eq!(st, 200, "tier 2 history: {body_t2}");
    let ids_t2 = message_ids_from_json(&body_t2);
    assert_eq!(ids_t2, tier2_ids, "② history exact set");
    assert!(!ids_t2.contains(&before_plain), "1ms before approval = 0");
    assert!(ids_t2.contains(&after_boundary), "1ms after approval = 1");
    assert!(
        ids_t2.contains(&called_root) && ids_t2.contains(&called_reply_before),
        "② keeps called thread even before approval"
    );
    assert!(
        !body_t2.contains("BEFORE-BOUNDARY-7437"),
        "② must strip quoted preview pointing to a hidden pre-approval message: {body_t2}"
    );
    assert!(!body_t2.contains("secret-before-7437.txt"));

    // ② replies on uncalled thread: before-approval reply hidden, after-approval reply visible.
    let (st, other_rep_t2) = rest_get_7437(&client, &on, &agent_bearer, &other_replies_path).await;
    assert_eq!(st, 200, "tier 2 other replies: {other_rep_t2}");
    assert_eq!(
        message_ids_from_json(&other_rep_t2),
        BTreeSet::from([other_reply_after])
    );
    let (st, called_rep_t2) =
        rest_get_7437(&client, &on, &agent_bearer, &called_replies_path).await;
    assert_eq!(st, 200, "tier 2 called replies: {called_rep_t2}");
    assert_eq!(
        message_ids_from_json(&called_rep_t2),
        BTreeSet::from([called_reply_before])
    );

    // 4. ③ (history): full history and attachment names match switch-off parity (AC 4 · 8).
    set_tier_7085(&su, &f, "history", approved_at).await;
    let (st, body_t3) = rest_get_7437(&client, &on, &agent_bearer, &history_path).await;
    assert_eq!(st, 200, "tier 3 history: {body_t3}");
    assert_eq!(message_ids_from_json(&body_t3), all_channel);
    assert!(body_t3.contains("secret-before-7437.txt"));
    assert!(body_t3.contains("visible-called-7437.txt"));

    // 5. Human reads + search and DM reads stay identical whether switch is ON or OFF (AC 12).
    for (label, base) in [("off", &off), ("on", &on)] {
        let (st, human_hist) = rest_get_7437(&client, base, &f.owner.jwt, &history_path).await;
        assert_eq!(st, 200, "human history ({label}): {human_hist}");
        assert_eq!(message_ids_from_json(&human_hist), all_channel);

        let search_path = format!("/v1/workspaces/{ws}/search/messages?q=BEFORE-BOUNDARY-7437");
        let (st, human_search) = rest_get_7437(&client, base, &f.owner.jwt, &search_path).await;
        assert_eq!(st, 200, "human search ({label}): {human_search}");
        assert!(human_search.contains("BEFORE-BOUNDARY-7437"));

        let (st, dm_hist) = rest_get_7437(&client, base, &agent_bearer, &dm_history_path).await;
        assert_eq!(st, 200, "agent DM history ({label}): {dm_hist}");
        assert_eq!(
            message_ids_from_json(&dm_hist),
            BTreeSet::from([dm_msg_old, dm_msg_new])
        );
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 + bootstrap_roles.sql (#7437)"]
async fn pagination_filters_before_slicing_across_history_replies_and_hosted_inbox_7437() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let (ws, channel, owner, agent) = (f.workspace, f.home, f.owner.id, f.agent);
    let agent_bearer = seed_generic_agent_bearer_7437(&su, ws, agent).await;

    let approved_at = Utc::now() - Duration::minutes(5);
    set_tier_7085(&su, &f, "since_approved", approved_at).await;

    // Seed 15 hidden (before approved_at) and 10 visible (after approved_at) interleaved messages.
    let mut visible_top_ids = BTreeSet::new();
    let mut hidden_top_ids = BTreeSet::new();
    let mut top_ordered = Vec::new();
    for i in 0..25_i64 {
        // Interleave: every 5th slot gets 2 visible and 3 hidden → 10 visible, 15 hidden.
        let is_visible = (i % 5) >= 3;
        let ts = if is_visible {
            approved_at + Duration::seconds(10 + i)
        } else {
            approved_at - Duration::seconds(60 - i)
        };
        let label = if is_visible {
            format!("VISIBLE-PAGE-{i}")
        } else {
            format!("HIDDEN-PAGE-{i}")
        };
        let id =
            seed_message_body_7437(&su, ws, channel, owner, &label, ts, None, None, None).await;
        if is_visible {
            visible_top_ids.insert(id);
        } else {
            hidden_top_ids.insert(id);
        }
        top_ordered.push((id, i + 1));
    }

    // Seed a thread with 15 hidden + 10 visible interleaved replies.
    let thread_root = seed_message_body_7437(
        &su,
        ws,
        channel,
        owner,
        "THREAD-ROOT-PAGE-7437",
        approved_at - Duration::seconds(120),
        None,
        None,
        None,
    )
    .await;
    let mut visible_reply_ids = BTreeSet::new();
    for i in 0..25_i64 {
        let is_visible = (i % 5) >= 3;
        let ts = if is_visible {
            approved_at + Duration::seconds(100 + i)
        } else {
            approved_at - Duration::seconds(110 - i)
        };
        let id = seed_message_body_7437(
            &su,
            ws,
            channel,
            owner,
            &format!("REPLY-{i}"),
            ts,
            Some(thread_root),
            None,
            None,
        )
        .await;
        if is_visible {
            visible_reply_ids.insert(id);
        }
    }
    sync_channel_seq_7437(&su, ws).await;

    // Seed the hosted inbox ledger with all 25 top-level message references (15 hidden + 10 visible).
    for (idx, (msg_id, seq)) in top_ordered.iter().enumerate() {
        sqlx::query(
            "INSERT INTO hosted_agent_inbox_event \
               (workspace_id, connection_id, agent_member_id, inbox_seq, event_kind, \
                source_channel_id, source_message_id, source_message_seq) \
             VALUES ($1, $2, $3, $4, 'message', $5, $6, $7)",
        )
        .bind(ws)
        .bind(f.connection)
        .bind(agent)
        .bind((idx + 1) as i64)
        .bind(channel)
        .bind(msg_id)
        .bind(seq)
        .execute(&su)
        .await
        .expect("seed hosted inbox event");
    }

    let on = start_server_7085(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    // 1. History page with limit=20 returns all 10 visible top-level (+ 10 visible replies = 20,
    //    or check exact visible set for a clean channel). Test replies page with limit=20 first:
    let replies_path =
        format!("/v1/workspaces/{ws}/channels/{channel}/messages/{thread_root}/replies?limit=20");
    let (st, replies_body) = rest_get_7437(&client, &on, &agent_bearer, &replies_path).await;
    assert_eq!(st, 200, "replies page: {replies_body}");
    let replies_json: Value = serde_json::from_str(&replies_body).unwrap();
    let got_replies = message_ids_from_json(&replies_body);
    assert_eq!(
        got_replies, visible_reply_ids,
        "replies limit=20 must return all 10 visible replies after filtering 15 hidden"
    );
    assert_eq!(got_replies.len(), 10);
    assert!(
        replies_json["nextCursor"].is_null(),
        "replies hasMore/nextCursor must be false/null when only 10 visible exist: {replies_json}"
    );

    // 2. Hosted inbox (`oort_inbox_read`) with limit=20 over 15 hidden + 10 visible interleaved:
    let inbox_res = tool(
        &client,
        &on,
        &f.bearer,
        "oort_inbox_read",
        json!({"limit": 20}),
    )
    .await;
    let sc = &inbox_res["result"]["structuredContent"];
    let events = sc["events"].as_array().expect("inbox events array");
    let inbox_msg_ids: BTreeSet<Uuid> = events
        .iter()
        .filter(|e| e["kind"] == json!("message"))
        .map(|e| Uuid::parse_str(e["messageId"].as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(
        inbox_msg_ids, visible_top_ids,
        "hosted inbox limit=20 must return all 10 visible items and 0 hidden items"
    );
    assert_eq!(inbox_msg_ids.len(), 10);
    assert!(
        inbox_msg_ids.is_disjoint(&hidden_top_ids),
        "0 hidden items in hosted inbox"
    );
    assert_eq!(
        sc["hasMore"],
        json!(false),
        "hosted inbox hasMore must be false when 15 hidden + 10 visible fit in limit=20: {sc}"
    );

    // 3. History page on a dedicated channel with ONLY 15 hidden + 10 visible top-level messages:
    let page_ch: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id, kind, name, created_by) \
         VALUES ($1, 'public', 'page-7437', $2) RETURNING id",
    )
    .bind(ws)
    .bind(owner)
    .fetch_one(&su)
    .await
    .expect("seed page channel");
    for member in [owner, agent] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(page_ch)
        .bind(member)
        .execute(&su)
        .await
        .expect("seat in page channel");
    }
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4, $5)",
    )
    .bind(ws)
    .bind(page_ch)
    .bind(agent)
    .bind(owner)
    .bind(approved_at)
    .execute(&su)
    .await
    .expect("seed tier 2 on page channel");
    let mut page_visible = BTreeSet::new();
    for i in 0..25_i64 {
        let is_visible = (i % 5) >= 3;
        let ts = if is_visible {
            approved_at + Duration::seconds(10 + i)
        } else {
            approved_at - Duration::seconds(60 - i)
        };
        let id = seed_message_body_7437(
            &su,
            ws,
            page_ch,
            owner,
            &format!("P-{i}"),
            ts,
            None,
            None,
            None,
        )
        .await;
        if is_visible {
            page_visible.insert(id);
        }
    }
    sync_channel_seq_7437(&su, ws).await;
    let page_path = format!("/v1/workspaces/{ws}/channels/{page_ch}/messages?limit=20");
    let (st, page_body) = rest_get_7437(&client, &on, &agent_bearer, &page_path).await;
    assert_eq!(st, 200, "history page limit=20: {page_body}");
    let got_page = message_ids_from_json(&page_body);
    assert_eq!(
        got_page, page_visible,
        "history limit=20 must return all 10 visible messages after filtering 15 hidden"
    );
    assert_eq!(got_page.len(), 10);
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 + bootstrap_roles.sql (#7437)"]
async fn channel_leave_revokes_read_grant_so_rejoin_cannot_revive_tier_or_block_direct_add_7437() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let (ws, owner, agent) = (f.workspace, f.owner.id, f.agent);
    let agent_bearer = seed_generic_agent_bearer_7437(&su, ws, agent).await;

    // Classify the agent as a team agent so direct-add with readTier (R30) is allowed.
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'legacy_team_hosted', classified_at = now(), \
                classification_pending_reason = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .expect("classify as team agent");

    // Create a fresh public channel with a past message before the agent joins.
    let ch: Uuid = sqlx::query_scalar(
        "INSERT INTO channel (workspace_id, kind, name, created_by) \
         VALUES ($1, 'public', 'rejoin-7437', $2) RETURNING id",
    )
    .bind(ws)
    .bind(owner)
    .fetch_one(&su)
    .await
    .expect("seed rejoin channel");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'owner')",
    )
    .bind(ws)
    .bind(ch)
    .bind(owner)
    .execute(&su)
    .await
    .expect("seat owner");
    let past_msg = seed_message_body_7437(
        &su,
        ws,
        ch,
        owner,
        "OLD-PAST-7437",
        Utc::now() - Duration::minutes(30),
        None,
        None,
        None,
    )
    .await;
    sync_channel_seq_7437(&su, ws).await;

    let on = start_server_7085(momo_app_pool().await, true).await;
    let off = start_server_7085(momo_app_pool().await, false).await;
    let client = reqwest::Client::new();

    // 1. Add team agent with ③ (history).
    let add_url = format!("{on}/v1/workspaces/{ws}/channels/{ch}/members");
    let res = client
        .post(&add_url)
        .bearer_auth(&f.owner.jwt)
        .json(&json!({"memberId": agent, "role": "member", "readTier": "history"}))
        .send()
        .await
        .expect("add with tier 3");
    assert_eq!(res.status().as_u16(), 200);

    let history_path = format!("/v1/workspaces/{ws}/channels/{ch}/messages?limit=50");
    let (st, hist_t3) = rest_get_7437(&client, &on, &agent_bearer, &history_path).await;
    assert_eq!(st, 200);
    assert!(
        message_ids_from_json(&hist_t3).contains(&past_msg),
        "positive control: ③ reads past message"
    );

    // 2. Remove the agent from the channel (must revoke the live read grant).
    let remove_url = format!("{on}/v1/workspaces/{ws}/channels/{ch}/members/{agent}");
    let res = client
        .delete(&remove_url)
        .bearer_auth(&f.owner.jwt)
        .send()
        .await
        .expect("remove agent");
    assert_eq!(res.status().as_u16(), 200);

    // 3. Re-add WITHOUT readTier: must NOT revive ③ (effective tier is ①, past message 0건
    //    even with the access layer switch OFF because a revoked row exists).
    let res = client
        .post(&add_url)
        .bearer_auth(&f.owner.jwt)
        .json(&json!({"memberId": agent, "role": "member"}))
        .send()
        .await
        .expect("re-add without tier");
    assert_eq!(res.status().as_u16(), 200);

    let grant_path = format!("/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant");
    let (st, grant_body) = rest_get_7437(&client, &on, &f.owner.jwt, &grant_path).await;
    assert_eq!(st, 200, "read-grant after rejoin: {grant_body}");
    let grant_json: Value = serde_json::from_str(&grant_body).unwrap();
    assert_eq!(
        grant_json["effectiveTier"],
        json!("mention_thread"),
        "re-add without tier must drop back to ①: {grant_json}"
    );
    assert!(
        grant_json["grant"].is_null(),
        "no live grant should survive channel removal: {grant_json}"
    );
    assert!(
        grant_json["lastRevokedAtMs"].is_number(),
        "revocation timestamp must be recorded: {grant_json}"
    );

    for (label, base) in [("on", &on), ("off", &off)] {
        let (st, hist) = rest_get_7437(&client, base, &agent_bearer, &history_path).await;
        assert_eq!(st, 200, "rejoined history ({label}): {hist}");
        assert!(
            message_ids_from_json(&hist).is_empty(),
            "old ③ must not revive after leave + rejoin ({label}): {hist}"
        );
    }

    // 4. Remove again, then re-add WITH a chosen readTier: must succeed (never blocked by
    //    `read_grant_already_exists`).
    let res = client
        .delete(&remove_url)
        .bearer_auth(&f.owner.jwt)
        .send()
        .await
        .expect("remove agent again");
    assert_eq!(res.status().as_u16(), 200);

    let res = client
        .post(&add_url)
        .bearer_auth(&f.owner.jwt)
        .json(&json!({"memberId": agent, "role": "member", "readTier": "since_approved"}))
        .send()
        .await
        .expect("re-add with chosen tier");
    let st = res.status().as_u16();
    let body = res.text().await.unwrap();
    assert_eq!(
        st, 200,
        "re-add with chosen tier must not fail with read_grant_already_exists: {body}"
    );
    let added_json: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(added_json["readGrant"]["tier"], json!("since_approved"));
}
