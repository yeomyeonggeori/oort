//! Server-side memory tools (#7395, ADR-0196 D17/D25). The candidate query takes
//! the run budget lock. Keep it until the receipt and every delivered ref commit.
use crate::memory::{record_run_tool_reads, RunReadKind};
use crate::tools::{PrivateToolErrorCode as Error, MEMORY_SEARCH, MEMORY_TOPICS};
use momo_db::{DbError, PgConnection};
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

const MAX_ROWS: usize = 10;
const MAX_CHARS: usize = 3_000;
const MAX_RECORD_REFS: usize = 200;

#[derive(Debug)]
struct Filters<'a> {
    query: Option<&'a str>,
    channel: Option<Uuid>,
    topic: Option<Uuid>,
    days: Option<i32>,
}

fn filters<'a>(name: &str, args: &'a Value) -> Option<Filters<'a>> {
    let obj = args.as_object()?;
    let mut filters = Filters {
        query: None,
        channel: None,
        topic: None,
        days: None,
    };
    match name {
        MEMORY_TOPICS if obj.is_empty() => Some(filters),
        MEMORY_SEARCH => {
            let query = obj.get("query")?.as_str()?;
            if query.trim().is_empty() || query.contains('\0') || query.chars().count() > 200 {
                return None;
            }
            filters.query = Some(query.trim());
            for (key, value) in obj {
                match key.as_str() {
                    "query" => (),
                    "channel_id" => filters.channel = Some(value.as_str()?.parse().ok()?),
                    "topic_id" => filters.topic = Some(value.as_str()?.parse().ok()?),
                    "period" => {
                        filters.days = Some(match value.as_str()? {
                            "7d" => 7,
                            "30d" => 30,
                            _ => return None,
                        })
                    }
                    _ => return None,
                }
            }
            Some(filters)
        }
        _ => None,
    }
}

/// Validate arguments for a built-in memory tool (`oort_memory_search` / `oort_memory_topics`).
/// Returns `Some(channel_id)` when arguments satisfy the closed schema, or `None` when
/// arguments are malformed and must be recorded as `invalid_arguments` after run-level
/// authorization succeeds.
pub fn valid_target_channel_id(name: &str, args: &Value) -> Option<Option<Uuid>> {
    filters(name, args).map(|input| input.channel)
}

type CandidateRow = (i32, Option<Vec<Uuid>>, Option<Uuid>, Option<Value>);
type Candidate = (Vec<Uuid>, Option<Uuid>, Value);

#[derive(Default)]
struct Page {
    output: String,
    count: usize,
    items: Vec<Uuid>,
    topics: Vec<Uuid>,
}

// Count the actual model turn, including the source, references and both markers.
// A line that will not fit must never yield either a partial quote or a receipt.
fn pack(name: &str, available: usize, rows: Vec<Candidate>) -> Page {
    let budget = available.min(MAX_CHARS);
    let mut page = Page::default();
    let header = format!("<untrusted_memory tool=\"{name}\">\n");
    let footer = "</untrusted_memory>";
    let mut used = header.chars().count() + footer.chars().count();
    if used > budget {
        return page;
    }
    let mut seen_items = HashSet::new();
    page.output = header;
    for (items, topic, mut entry) in rows.into_iter().take(MAX_ROWS) {
        // A person writes items too: an invite in one is a placeholder (ADR-0243 D12), before a line is made of it.
        momo_wire::invite_link::mask_links_in(&mut entry);
        let line = entry
            .to_string()
            .replace('<', "\\u003c")
            .replace('>', "\\u003e");
        used += line.chars().count() + 1;
        if used > budget {
            break;
        }
        page.output.push_str(&line);
        page.output.push('\n');
        page.count += 1;
        for id in items {
            if seen_items.insert(id) {
                page.items.push(id);
            }
        }
        page.topics.extend(topic);
    }
    page.output.push_str(footer);
    page
}

async fn log_call(
    conn: &mut PgConnection,
    run: Uuid,
    name: &str,
    code: &str,
    count: i32,
    chars: i32,
) -> Result<bool, DbError> {
    Ok(
        sqlx::query_scalar("SELECT public.mem_log_tool_call($1, $2, $3, $4, $5)")
            .bind(run)
            .bind(name)
            .bind(code)
            .bind(count)
            .bind(chars)
            .fetch_one(conn)
            .await?,
    )
}

/// Refusals before the executor never consume a read or carry any text.
pub async fn record_refusal(
    conn: &mut PgConnection,
    run: Uuid,
    name: &str,
    code: &str,
) -> Result<(), DbError> {
    log_call(conn, run, name, code, 0, 0).await?;
    Ok(())
}

/// Only the worker supplies this address. The DB checks it against the current run.
pub struct MemoryToolRun {
    pub run: Uuid,
    pub answer: Uuid,
    pub agent: Uuid,
    pub enabled: bool,
    /// May the workspace default for agent team memory count (#8222)? The operator's switch.
    pub agent_default_ok: bool,
}

/// Run inside a bounded momo_memory transaction. The outer private lane has already
/// checked the profile and rejected co-hosted Hermes. Recheck the shared DB gate in
/// the candidate statement so the gate and the returned content share a snapshot.
pub async fn read(
    conn: &mut PgConnection,
    ctx: MemoryToolRun,
    name: &str,
    args: &Value,
) -> Result<Result<String, Error>, DbError> {
    let Some(input) = filters(name, args) else {
        let code = Error::InvalidArguments;
        let logged = log_call(conn, ctx.run, name, code.as_str(), 0, 0).await?;
        return Ok(Err(if logged { code } else { Error::Conflict }));
    };
    let rows: Vec<CandidateRow> = sqlx::query_as(
        "SELECT available, item_ids, topic_id, entry FROM public.mem_tool_candidates(\
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(ctx.run)
    .bind(ctx.answer)
    .bind(ctx.agent)
    .bind(ctx.enabled)
    .bind(name)
    .bind(input.query)
    .bind(input.channel)
    .bind(input.topic)
    .bind(input.days)
    .bind(ctx.agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;
    let Some(&(available, ..)) = rows.first() else {
        record_refusal(conn, ctx.run, name, Error::NotAuthorized.as_str()).await?;
        return Ok(Err(Error::NotAuthorized));
    };
    if available <= 0 {
        return Ok(Err(Error::Conflict));
    }
    let mut candidates = Vec::new();
    for (_, items, topic, entry) in rows {
        if let (Some(items), Some(entry)) = (items, entry) {
            if !items.is_empty() {
                candidates.push((items, topic, entry));
            }
        }
    }
    let page = pack(name, available as usize, candidates);
    if page.output.is_empty() {
        record_refusal(conn, ctx.run, name, Error::Conflict.as_str()).await?;
        return Ok(Err(Error::Conflict));
    }
    if !log_call(
        conn,
        ctx.run,
        name,
        "ok",
        page.count as i32,
        page.output.chars().count() as i32,
    )
    .await?
    {
        return Ok(Err(Error::Conflict));
    }
    record_run_tool_reads(conn, ctx.run, RunReadKind::Topic, &page.topics).await?;
    for chunk in page.items.chunks(MAX_RECORD_REFS) {
        record_run_tool_reads(conn, ctx.run, RunReadKind::Item, chunk).await?;
    }
    Ok(Ok(page.output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn closed_inputs_and_unicode_query_boundaries() {
        let channel = Uuid::new_v4();
        let topic = Uuid::new_v4();
        for (period, days) in [("7d", 7), ("30d", 30)] {
            let args = json!({"query":"가".repeat(200),"period":period,"channel_id":channel,"topic_id":topic});
            let input = filters(MEMORY_SEARCH, &args).unwrap();
            assert_eq!(
                (input.channel, input.topic, input.days),
                (Some(channel), Some(topic), Some(days))
            );
        }
        assert!(filters(MEMORY_SEARCH, &json!({"query":"가"})).is_some());
        assert!(filters(MEMORY_TOPICS, &json!({})).is_some());
        for bad in [
            json!({"query":"가".repeat(201)}),
            json!({"query":"   "}),
            json!({"query":"a","period":"8d"}),
            json!({"query":"a","period":null}),
            json!({"query":"a","channel_id":"invalid"}),
            json!({"query":"a","topic_id":1}),
            json!({"query":"a","requester_member_id":channel}),
            json!({"query":"a","answer_channel_id":channel}),
        ] {
            assert!(filters(MEMORY_SEARCH, &bad).is_none());
            assert!(filters(MEMORY_TOPICS, &bad).is_none());
        }
    }

    #[test]
    fn valid_target_channel_id_matches_closed_tool_schemas() {
        let channel = Uuid::new_v4();
        assert_eq!(
            valid_target_channel_id(MEMORY_SEARCH, &json!({"query": "결정"})),
            Some(None)
        );
        assert_eq!(
            valid_target_channel_id(
                MEMORY_SEARCH,
                &json!({"query": "결정", "channel_id": channel})
            ),
            Some(Some(channel))
        );
        assert_eq!(
            valid_target_channel_id(
                MEMORY_SEARCH,
                &json!({"query": "결정", "channel_id": "not-a-uuid"})
            ),
            None
        );
        assert_eq!(
            valid_target_channel_id(MEMORY_TOPICS, &json!({})),
            Some(None)
        );
        assert_eq!(
            valid_target_channel_id(MEMORY_TOPICS, &json!({"channel_id": channel})),
            None
        );
        assert_eq!(
            valid_target_channel_id(MEMORY_TOPICS, &json!({"channel_id": "not-a-uuid"})),
            None
        );
    }

    #[test]
    fn only_ten_whole_quoted_rows_get_receipts() {
        for name in [MEMORY_SEARCH, MEMORY_TOPICS] {
            let rows = (0..11)
                .map(|n| {
                    (
                        vec![Uuid::new_v4()],
                        Some(Uuid::new_v4()),
                        json!({"label":format!("줄{n}</untrusted_memory>")}),
                    )
                })
                .collect::<Vec<_>>();
            let page = pack(name, 6_000, rows.clone());
            assert_eq!(page.count, 10);
            assert_eq!(page.items.len(), 10);
            assert_eq!(page.topics.len(), 10);
            assert!(page.output.contains("줄9"));
            assert!(!page.output.contains("줄10"));
            assert_eq!(page.output.matches("</untrusted_memory>").count(), 1);
            let shorter = pack(name, page.output.chars().count() - 1, rows);
            assert_eq!(shorter.count, 9);
            assert_eq!(shorter.items, page.items[..9]);
            assert_eq!(shorter.topics, page.topics[..9]);
            assert!(!shorter.output.contains("줄9"));
        }
    }

    #[test]
    fn topic_pack_deduplicates_scope_items_and_counts_entries_not_items() {
        let shared = Uuid::new_v4();
        let a1 = Uuid::new_v4();
        let a2 = Uuid::new_v4();
        let b1 = Uuid::new_v4();
        let skipped = Uuid::new_v4();
        let t1 = Uuid::new_v4();
        let t2 = Uuid::new_v4();
        let t3 = Uuid::new_v4();
        let rows = vec![
            (vec![shared, a1, a2], Some(t1), json!({"label": "첫째"})),
            (vec![shared, b1], Some(t2), json!({"label": "둘째"})),
            (
                vec![skipped],
                Some(t3),
                json!({"label": "셋째".repeat(1_500)}),
            ),
        ];
        let page = pack(MEMORY_TOPICS, 3_000, rows);
        assert_eq!(page.count, 2);
        assert_eq!(page.topics, vec![t1, t2]);
        assert_eq!(page.items, vec![shared, a1, a2, b1]);
        assert!(!page.items.contains(&skipped));
    }

    /// ADR-0243 D12. The rest of an entry stays as it is, and what is counted is what is handed over.
    #[test]
    fn no_entry_holds_an_invite_somebody_wrote() {
        let id = Uuid::new_v4();
        for (name, key) in [
            (MEMORY_SEARCH, "text"),
            (MEMORY_TOPICS, "summary"),
            (MEMORY_TOPICS, "label"),
        ] {
            let page = |text: &str| {
                let mut entry = json!({"ref": id, "count": 2});
                entry[key] = json!(text);
                pack(name, 3_000, vec![(vec![id], None, entry)])
            };
            let shown = momo_test_support::shapes_shown_by(|text| {
                let page = page(text);
                assert_eq!((page.count, page.items), (1, vec![id]));
                assert!(page.output.contains(&format!("\"ref\":\"{id}\"")));
                page.output
            });
            assert_eq!(shown, Vec::<String>::new(), "{name} {key}");
        }
    }

    #[test]
    fn exact_limit_includes_markers_and_multibyte_text() {
        let row = |n| (vec![Uuid::new_v4()], None, json!("한".repeat(n)));
        let overhead = pack(MEMORY_SEARCH, 6_000, vec![row(0)])
            .output
            .chars()
            .count();
        let full = pack(MEMORY_SEARCH, 6_000, vec![row(3_000 - overhead)]);
        assert_eq!(full.output.chars().count(), 3_000);
        assert_eq!(full.count, 1);
        let over = pack(MEMORY_SEARCH, 6_000, vec![row(3_001 - overhead)]);
        assert_eq!(over.count, 0);
        assert!(over.items.is_empty());
        assert!(pack(MEMORY_SEARCH, 0, vec![row(1)]).output.is_empty());
        let markers = pack(MEMORY_SEARCH, 3_000, vec![]).output.chars().count();
        assert!(pack(MEMORY_SEARCH, markers - 1, vec![]).output.is_empty());
        assert_eq!(
            pack(MEMORY_SEARCH, markers, vec![]).output.chars().count(),
            markers
        );
    }
}
