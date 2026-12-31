//! ADR-0249 §3 / ADR-0219 T3. Requires an isolated migrated PG with bootstrap_roles.sql.
//! The fixture writes as momo_app and reads as momo_helper_read, both under tenant RLS.

use momo_agent::audience::{audience_history_floor, room_has_active_guest_in_tx, HistoryFloor};
use momo_db::{sqlx, with_tenant_tx, DbError, PgConnection};
use momo_messaging::agent_context_window_for_chain_in_tx;
use momo_test_support::superuser_pool_with_max;
use uuid::Uuid;

#[derive(Clone, Copy)]
struct Room {
    ws: Uuid,
    channel: Uuid,
    run: Uuid,
    trigger: Uuid,
    person: Uuid,
    agent: Uuid,
    guests: [Uuid; 2],
}

async fn exec(conn: &mut PgConnection, sql: &str) {
    sqlx::Executor::execute(conn, sql).await.unwrap();
}

impl Room {
    async fn seed(conn: &mut PgConnection, ws: Uuid) -> Self {
        let [channel, run, trigger, person, agent, g, h] = std::array::from_fn(|_| Uuid::new_v4());
        exec(conn, &format!("
            SET LOCAL ROLE momo_app;
            INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'a-{}', 'room');
            INSERT INTO channel (workspace_id, id, kind, name) VALUES ('{ws}', '{channel}', 'public', 'room');
            INSERT INTO member (workspace_id, id, kind, display_name, handle) VALUES
                ('{ws}', '{person}', 'human', 'person', 'person'),
                ('{ws}', '{agent}', 'agent', 'agent', 'agent'),
                ('{ws}', '{g}', 'human', 'one', 'one'),
                ('{ws}', '{h}', 'human', 'two', 'two');
            INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES
                ('{ws}', '{person}', 'member'), ('{ws}', '{g}', 'guest'), ('{ws}', '{h}', 'guest');
            INSERT INTO membership (workspace_id, channel_id, member_id)
                SELECT '{ws}', '{channel}', id FROM member WHERE workspace_id = '{ws}';
            INSERT INTO message (workspace_id, channel_id, id, author_member_id, seq, hlc_ts, body)
                SELECT '{ws}', '{channel}', CASE WHEN n=9 THEN '{trigger}'::uuid ELSE gen_random_uuid() END,
                       '{person}', n, n, 'line' FROM generate_series(1,9) n;
            INSERT INTO agent_run (workspace_id, id, channel_id, agent_member_id, trigger_message_id,
                                   on_behalf_of_member_id, idempotency_key)
                VALUES ('{ws}', '{run}', '{channel}', '{agent}', '{trigger}', '{person}', 'mention:{trigger}:{agent}');
        ", ws.simple())).await;
        Self {
            ws,
            channel,
            run,
            trigger,
            person,
            agent,
            guests: [g, h],
        }
    }

    async fn check(&self, conn: &mut PgConnection, expected: HistoryFloor, guest: bool) {
        exec(conn, "SET LOCAL ROLE momo_helper_read").await;
        assert_eq!(
            audience_history_floor(conn, self.ws, self.channel, self.run)
                .await
                .unwrap(),
            expected
        );
        assert_eq!(
            room_has_active_guest_in_tx(conn, self.ws, self.channel).await,
            guest
        );
    }

    async fn window(&self, conn: &mut PgConnection, first: Option<Uuid>, start: i64) {
        let rows = agent_context_window_for_chain_in_tx(
            conn,
            self.channel,
            self.trigger,
            10,
            Some(self.agent),
            first,
        )
        .await
        .unwrap();
        let seq = rows
            .iter()
            .map(|m| m["seq"].as_i64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(seq, (start..=9).collect::<Vec<_>>());
    }

    // The root author still counts, but the seat belongs to the current agent.
    async fn child(&self, conn: &mut PgConnection) {
        let (ws, channel, parent, person) = (self.ws, self.channel, self.run, self.person);
        let (agent, run) = (Uuid::new_v4(), Uuid::new_v4());
        exec(conn, &format!("
            SAVEPOINT child;
            INSERT INTO member (workspace_id, id, kind, display_name, handle)
                VALUES ('{ws}', '{agent}', 'agent', 'child', 'child');
            INSERT INTO membership (workspace_id, channel_id, member_id, history_from_seq)
                VALUES ('{ws}', '{channel}', '{agent}', 7);
            INSERT INTO agent_run (workspace_id, id, channel_id, agent_member_id, parent_run_id, depth)
                VALUES ('{ws}', '{run}', '{channel}', '{agent}', '{parent}', 1);
        ")).await;
        let child = Self {
            agent,
            run,
            ..*self
        };
        child.check(conn, HistoryFloor::From(7), true).await;
        exec(
            conn,
            &format!(
                "SET LOCAL ROLE momo_app;
            UPDATE membership SET history_from_seq=8 WHERE member_id='{person}'"
            ),
        )
        .await;
        child.check(conn, HistoryFloor::From(8), true).await;
        exec(conn, "ROLLBACK TO child; RELEASE child").await;
    }

    async fn matrix(&self, conn: &mut PgConnection) {
        // Each digit is full, bounded, or unknown. Lose a required seat or a
        // guest's workspace role. Distinct bounds let every participant win.
        let mut cases = 0;
        for guests in 0..=2 {
            for mut digits in 0..3_usize.pow(2 + guests) {
                let mut changes = String::from("SAVEPOINT example;");
                let mut unknown = false;
                let mut seats = 4;
                let mut start = 1;
                let [g, h] = self.guests;
                for (i, (member, seq)) in [(self.person, 4), (self.agent, 6), (g, 8), (h, 3)]
                    .into_iter()
                    .enumerate()
                {
                    let state = digits % 3;
                    digits /= 3;
                    if i >= 2 + guests as usize || (i < 2 && state == 2) {
                        seats -= 1;
                        changes += &format!("DELETE FROM membership WHERE member_id='{member}';");
                    } else if state == 2 {
                        changes += &format!(
                            "DELETE FROM workspace_membership WHERE member_id='{member}';"
                        );
                    } else if state == 1 {
                        changes += &format!("UPDATE membership SET history_from_seq={seq} WHERE member_id='{member}';");
                        if seq > start {
                            start = seq;
                        }
                    }
                    unknown |= state == 2;
                }
                exec(conn, &changes).await;
                let expected = if unknown {
                    HistoryFloor::Denied
                } else if start == 1 {
                    HistoryFloor::Full
                } else {
                    HistoryFloor::From(start)
                };
                self.check(conn, expected, guests > 0 || seats == 0).await;
                if !unknown {
                    self.window(conn, None, start).await;
                }
                exec(conn, "ROLLBACK TO example; RELEASE example").await;
                cases += 1;
            }
        }
        assert_eq!(cases, 9 + 27 + 81);
    }
}

#[tokio::test]
#[ignore = "isolated PG with migrations and bootstrap roles"]
async fn audience_history_floor_pg() {
    let pool = superuser_pool_with_max(1).await;
    let ws = Uuid::new_v4();
    let room = with_tenant_tx(&pool, ws, |conn| {
        Box::pin(async move {
            let room = Room::seed(conn, ws).await;
            room.matrix(conn).await;
            room.child(conn).await;
            let [g, h] = room.guests;
            let person = room.person;
            let agent = room.agent;
            exec(
                conn,
                &format!(
                    "
            UPDATE membership SET history_from_seq=8 WHERE member_id IN ('{g}', '{h}');
            UPDATE membership SET left_at=now() WHERE member_id='{g}';
            UPDATE member SET status='suspended' WHERE id='{h}';
        "
                ),
            )
            .await;
            room.check(conn, HistoryFloor::Full, false).await;
            room.window(conn, None, 1).await;
            room.window(conn, Some(g), 8).await;
            exec(
                conn,
                &format!(
                    "SET LOCAL ROLE momo_app;
            UPDATE membership SET left_at=NULL, role='guest' WHERE member_id='{g}';
            UPDATE workspace_membership SET role='member' WHERE member_id='{g}';
            UPDATE member SET status='active', deleted_at=now() WHERE id='{h}';
        "
                ),
            )
            .await;
            room.check(conn, HistoryFloor::Full, false).await;
            exec(
                conn,
                &format!(
                    "SET LOCAL ROLE momo_app;
            UPDATE workspace_membership SET role='guest' WHERE member_id='{person}';
            UPDATE membership SET history_from_seq=5 WHERE member_id='{person}';
        "
                ),
            )
            .await;
            room.check(conn, HistoryFloor::From(5), true).await;
            for (change, has_guest) in [
                (
                    format!("DELETE FROM workspace_membership WHERE member_id='{person}'"),
                    true,
                ),
                (
                    format!("UPDATE membership SET left_at=now() WHERE member_id='{agent}'"),
                    true,
                ),
                (
                    format!("UPDATE membership SET left_at=now() WHERE member_id='{person}'"),
                    false,
                ),
                (
                    format!("UPDATE member SET status='suspended' WHERE id='{agent}'"),
                    true,
                ),
                (
                    format!("UPDATE agent_run SET on_behalf_of_member_id='{g}'"),
                    true,
                ),
                ("UPDATE message SET sent_via='server_template'".into(), true),
                ("UPDATE channel SET archived_at=now()".into(), true),
            ] {
                exec(
                    conn,
                    &format!("SAVEPOINT closed; SET LOCAL ROLE momo_app; {change}"),
                )
                .await;
                room.check(conn, HistoryFloor::Denied, has_guest).await;
                exec(conn, "ROLLBACK TO closed; RELEASE closed").await;
            }
            exec(conn, "SAVEPOINT unreadable").await;
            assert!(sqlx::query("SELECT 1/0").execute(&mut *conn).await.is_err());
            assert!(audience_history_floor(conn, ws, room.channel, room.run)
                .await
                .is_err());
            assert!(room_has_active_guest_in_tx(conn, ws, room.channel).await);
            exec(conn, "ROLLBACK TO unreadable").await;
            Ok::<_, DbError>(room)
        })
    })
    .await
    .unwrap();

    let other = Uuid::new_v4();
    with_tenant_tx(&pool, other, |conn| {
        Box::pin(async move {
            let local = Room::seed(conn, other).await;
            local.check(conn, HistoryFloor::Full, true).await;
            let seats: i64 =
                sqlx::query_scalar("SELECT count(*) FROM membership WHERE channel_id=$1")
                    .bind(room.channel)
                    .fetch_one(&mut *conn)
                    .await?;
            assert_eq!(seats, 0);
            for id in [ws, other] {
                Room { ws: id, ..room }
                    .check(conn, HistoryFloor::Denied, true)
                    .await;
            }
            Ok(())
        })
    })
    .await
    .unwrap();
}
