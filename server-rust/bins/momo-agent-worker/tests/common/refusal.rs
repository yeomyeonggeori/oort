//! A database that refuses a write (ADR-0245 CQ2-8, #8097): the next `times` transactions that make it are
//! undone whole, with the error a deadlock leaves. Everything around it is the shipped code: a trigger raises
//! the error, and what counts is a sequence — `nextval` is the one thing an undone transaction leaves behind.
//!
//! A refusal names one agent or one run of the test that made it, so one that outlives its test (the test
//! failed first) stands in nobody's way.

// a test file takes the parts of this module it needs; the others are another file's
#![allow(dead_code)]

use momo_db::PgPool;
use uuid::Uuid;

/// The write that is refused.
pub struct Write {
    table: &'static str,
    on: &'static str,
    when: String,
}

impl Write {
    /// `agent` says something: an answer, or the sentence of a turn that has none.
    pub fn words_of(agent: Uuid) -> Write {
        Write::message(agent, "text")
    }

    /// `agent` puts a card up.
    pub fn cards_of(agent: Uuid) -> Write {
        Write::message(agent, "approval_request")
    }

    /// A line says what a tool that `agent` called has returned.
    pub fn results_of(agent: Uuid) -> Write {
        Write::message(agent, "tool_result")
    }

    fn message(agent: Uuid, kind: &str) -> Write {
        Write {
            table: "message",
            on: "INSERT",
            when: format!("NEW.author_member_id = '{agent}' AND NEW.type = '{kind}'"),
        }
    }

    /// The run is given this status.
    pub fn status_of(run: Uuid, status: &str) -> Write {
        Write {
            table: "agent_run",
            on: "UPDATE",
            when: format!("NEW.id = '{run}' AND NEW.status = '{status}'"),
        }
    }
}

pub struct Refusal {
    su: PgPool,
    name: String,
    table: &'static str,
}

impl Refusal {
    pub async fn of(su: &PgPool, write: Write, times: i64) -> Refusal {
        let name = format!("refusal_{}", Uuid::new_v4().simple());
        let Write { table, on, when } = write;
        for statement in [
            format!("CREATE SEQUENCE {name}"),
            format!(
                "CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER \
                 SET search_path = public AS $$ BEGIN \
                   IF nextval('{name}') <= {times} THEN \
                     RAISE EXCEPTION 'refused by a test' USING ERRCODE = '40P01'; \
                   END IF; \
                   RETURN NEW; END $$"
            ),
            format!(
                "CREATE TRIGGER {name} BEFORE {on} ON {table} FOR EACH ROW WHEN ({when}) \
                 EXECUTE FUNCTION {name}()"
            ),
        ] {
            sqlx::query(&statement)
                .execute(su)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
        }
        Refusal {
            su: su.clone(),
            name,
            table,
        }
    }

    /// How often the write was tried, refused or not.
    pub async fn tried(&self) -> i64 {
        sqlx::query_scalar(&format!(
            "SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM {}",
            self.name
        ))
        .fetch_one(&self.su)
        .await
        .expect("the count of a refusal")
    }

    /// The database is itself again.
    pub async fn lift(self) {
        let Refusal { su, name, table } = self;
        for statement in [
            format!("DROP TRIGGER {name} ON {table}"),
            format!("DROP FUNCTION {name}()"),
            format!("DROP SEQUENCE {name}"),
        ] {
            sqlx::query(&statement)
                .execute(&su)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
        }
    }
}
