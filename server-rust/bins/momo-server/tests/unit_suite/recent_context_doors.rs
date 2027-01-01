//! #8092 — who gets at the payload of a queued job, and what each of them does about the context window on it.
//!
//! A job carries a window of its room's recent messages. Whoever hands the job out brings the window up to date first, with
//! `momo_messaging::refresh_context_windows_in_tx` (what that does is measured in `recent_context_pg`). Two closed lists are held
//! equal to the source of every crate: the functions that take a payload out of the outbox (`READERS`, as far as
//! `takes_a_payload` sees them), and those that get a job from them or build a model's request from its window (`DOORS`).
//!
//! * A function that is not on its list turns this red, and so does a line whose function is gone: a new way out has to say
//!   what it does about the window.
//! * A function by which the window leaves has to bring it up to date in its own body, after everything else there that
//!   touches it.

use super::agent_identity_doors::{calls, code_only};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

const PORT: &str = "bins/momo-server/src/routes/agent_port_tools.rs";
const GATEWAY: &str = "bins/momo-server/src/routes/agent_gateway.rs";

/// Where a payload comes out of a row of the outbox, and of what.
#[rustfmt::skip]
const READERS: &[(&str, &str, &str)] = &[
    ("crates/momo-outbox/src/agent_job.rs", "claim_sql", "the jobs our worker takes: claim_agent_job_batch, claim_agent_job_sparing"),
    ("crates/momo-outbox/src/agent_job.rs", "name_run_of_claimed_job_in_tx", "a greeting that our worker has already taken; it is queued without a window"),
    ("crates/momo-outbox/src/gateway.rs", "claim_gateway_jobs", "the jobs that are taken from outside: claim_gateway_jobs_in_tx, claim_hosted_gateway_jobs_in_tx"),
    ("crates/momo-outbox/src/gateway.rs", "hosted_job_payload_in_tx", "one job, by its handle"),
    ("crates/momo-outbox/src/gateway.rs", "list_claimable_hosted_jobs_in_tx", "jobs that wait"),
    ("crates/momo-outbox/src/gateway.rs", "read_hosted_leased_job_in_tx", "one job, by its lease"),
    ("crates/momo-outbox/src/push.rs", "claim_push_candidate_batch", "a push; not a job"),
    ("crates/momo-outbox/src/push.rs", "claim_push_system_batch", "a push; not a job"),
    ("crates/momo-outbox/src/relay.rs", "claim_batch", "a frame or a webhook; not a job"),
    ("crates/momo-outbox/src/relay.rs", "claim_broadcast_batch", "a frame; the one about a job has no window (mention_job_broadcast_payload)"),
    ("crates/momo-outbox/src/release.rs", "claim_release_batch", "a room to let go of; not a job"),
    ("crates/momo-outbox/src/webhook.rs", "claim_webhook_delivery_batch", "a webhook; not a job"),
    ("crates/momo-outbox/src/webhook.rs", "load_failed_webhook_delivery_in_tx", "a webhook that failed; not a job"),
];

/// The functions whose callers have a job in their hands, and where the name means that.
const SOURCES: &[(&str, &str)] = &[
    ("claim_agent_job_batch", ""),
    ("claim_agent_job_sparing", ""),
    ("claim_gateway_jobs_in_tx", ""),
    ("claim_hosted_gateway_jobs_in_tx", ""),
    ("hosted_job_payload_in_tx", ""),
    ("list_claimable_hosted_jobs_in_tx", ""),
    ("read_hosted_leased_job_in_tx", ""),
    // The claims of the Agent Port and of the gateway, over the two above.
    ("claim_open_jobs_in_tx", PORT),
    ("claim_jobs_where_it_sits_in_tx", GATEWAY),
    // Our worker's request to its model.
    ("assemble", "bins/momo-agent-worker/src/"),
];

/// What becomes of the window of the job.
#[derive(Debug, Clone, Copy)]
enum Window {
    /// It leaves, after the call `by` in the function's own body has brought it up to date: when the calls named in
    /// `after` are over, and before the one that is named in `before`.
    Leaves {
        by: &'static str,
        after: &'static [&'static str],
        before: Option<&'static str>,
    },
    /// The job goes on inside the server, to a function that is on this list for it.
    GoesTo(&'static str),
    /// Nothing of it leaves. What the payload is read for.
    Stays(&'static str),
}

use Window::{GoesTo, Leaves, Stays};

const REFRESH: &str = "refresh_context_windows_in_tx";

#[rustfmt::skip]
const DOORS: &[(&str, &str, Window)] = &[
    ("bins/momo-agent-worker/src/lib.rs", "assemble_prepared_turn", Leaves { by: "refresh_recent_messages", after: &["hydrate_resume_context", "execute_approved_tool", "refresh_and_reseal", "serve_with_stats"], before: Some("assemble") }),
    ("bins/momo-agent-worker/src/lib.rs", "drain_once", GoesTo("assemble_prepared_turn")),
    ("bins/momo-agent-worker/src/seats.rs", "claim", GoesTo("assemble_prepared_turn")),
    ("bins/momo-server/src/routes/agent_gateway.rs", "claim_jobs_where_it_sits_in_tx", GoesTo("pending_jobs")),
    ("bins/momo-server/src/routes/agent_gateway.rs", "pending_jobs", Leaves { by: REFRESH, after: &["claim_jobs_where_it_sits_in_tx", "hold_gateway_snapshot_to_read_floor_in_tx"], before: None }),
    ("bins/momo-server/src/routes/agent_port_memory_gate.rs", "evaluate_agent_port_memory_gate_in_tx", Stays("whose job it is, for a yes or no")),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "claim_open_jobs_in_tx", GoesTo("jobs_claim")),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "handle_job_scope_in_tx", Stays("who called, and from where")),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "is_signal_run_or_job_in_tx", Stays("whether it is a signal's")),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "job_start", Leaves { by: REFRESH, after: &["claim_open_jobs_in_tx", "read_hosted_leased_job_in_tx", "projected_job_payload", "strip_job_content", "narrow_work_snapshot_to_thread_in_tx", "hold_job_snapshot_to_read_floor"], before: None }),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "jobs_claim", Leaves { by: REFRESH, after: &["claim_open_jobs_in_tx", "projected_job_payload", "strip_job_content", "narrow_work_snapshot_to_thread_in_tx", "hold_job_snapshot_to_read_floor"], before: None }),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "signal_job_tool_gate", Stays("whether it is a signal's")),
    ("bins/momo-server/src/routes/agent_runs.rs", "assemble_progress_in_tx", Stays("which run stands where in the line")),
    ("bins/momo-server/src/routes/agent_wake.rs", "tell_next_in_tx", Stays("whether a job waits")),
    ("bins/momo-server/src/routes/hosted_agent_connections.rs", "agent_liveness", Stays("since when a job waits")),
    ("bins/momo-server/src/routes/hosted_agent_connections.rs", "attach_liveness", Stays("since when a job waits")),
];

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub(super) struct Function {
    pub(super) name: String,
    /// The lines it is on, from `fn` to its last brace.
    lines: std::ops::RangeInclusive<usize>,
    /// Without comments and literals.
    pub(super) code: String,
}

/// From an opening brace to behind the one that closes it.
fn closing(code: &str, open: usize) -> usize {
    let mut depth = 0;
    for (at, c) in code[open..].char_indices() {
        depth += match c {
            '{' => 1,
            '}' => -1,
            _ => 0,
        };
        if depth == 0 {
            return open + at + 1;
        }
    }
    code.len()
}

/// The functions of a source file with a body, without those of its test modules.
pub(super) fn functions(text: &str) -> Vec<Function> {
    let code = code_only(text);
    let mut skipped = Vec::new();
    for (at, attribute) in code.match_indices("#[cfg(test)]") {
        let item = code[at + attribute.len()..].trim_start();
        if item.starts_with("mod ") || item.starts_with("pub mod ") {
            let open = code[at..].find('{').map_or(code.len(), |open| at + open);
            skipped.push(at..closing(&code, open));
        }
    }
    let line = |at: usize| code[..at].matches('\n').count();
    let word = |c: char| c.is_alphanumeric() || c == '_';
    let mut found = Vec::new();
    for (at, _) in code.match_indices("fn ") {
        let inside = code[..at].chars().next_back().is_some_and(word);
        let name: String = code[at + 3..].chars().take_while(|c| word(*c)).collect();
        if inside || name.is_empty() || skipped.iter().any(|module| module.contains(&at)) {
            continue;
        }
        // A declaration without a body ends first.
        let Some(open) = code[at..].find(['{', ';']).map(|open| at + open) else {
            continue;
        };
        if code[open..].starts_with('{') {
            let end = closing(&code, open);
            found.push(Function {
                name,
                lines: line(at)..=line(end),
                code: code[at..end].to_string(),
            });
        }
    }
    found
}

/// Every source file of every crate: its path under `server-rust` and its text.
pub(super) fn sources() -> Vec<(String, String)> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, String)>) {
        for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())) {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                walk(&path, root, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                let name = path.strip_prefix(root).expect("under the root");
                let text = fs::read_to_string(&path).expect("a source file");
                out.push((name.to_string_lossy().replace('\\', "/"), text));
            }
        }
    }
    let root = root();
    let mut out = Vec::new();
    for group in ["bins", "crates"] {
        for krate in fs::read_dir(root.join(group)).expect("the crates") {
            let src = krate.expect("a crate").path().join("src");
            if src.is_dir() {
                walk(&src, &root, &mut out);
            }
        }
    }
    assert!(out.len() > 300, "every source file is read: {}", out.len());
    out
}

/// Does this source take a payload out of a row of the outbox: all of it, or the window that is on it? Seen are a column of
/// that name and `*` in what a statement gives back, the name in a list of columns that stands by itself, and the column read
/// off a row by its name. A statement put together in another way is not.
fn takes_a_payload(text: &str) -> bool {
    let code = |line: &&str| !line.trim_start().starts_with("//");
    let text = text.lines().filter(code).collect::<Vec<_>>().join("\n");
    let any = |name: &str, taken: fn(&str, &str) -> bool| {
        text.match_indices(name)
            .any(|(at, _)| taken(&text[..at], &text[at + name.len()..]))
    };
    text.contains("outbox") && (any("payload", takes_it_whole) || any("*", takes_every_column))
}

/// What stands before a column in its statement: the words, without what is in brackets that are closed again, and whether a
/// bracket is still open.
fn statement_before(before: &str) -> (Vec<String>, bool) {
    let sql = before.rsplit('"').next().unwrap_or("");
    let (mut closed, mut inside, mut level) = (0, false, Vec::new());
    for c in sql.chars().rev() {
        match c {
            ')' => closed += 1,
            '(' if closed > 0 => closed -= 1,
            '(' => {
                inside = true;
                level.push(' ');
            }
            _ if closed == 0 => level.push(c),
            _ => {}
        }
    }
    let level: String = level.into_iter().rev().collect();
    let words = level.split(|c: char| !c.is_alphanumeric() && c != '_');
    let words = words.filter(|word| !word.is_empty()).map(str::to_string);
    (words.collect(), inside)
}

/// Does the statement give back what stands here? A copy from one row to another is none. `None` without a clause.
fn is_given_back(words: &[String]) -> Option<bool> {
    let clauses = [
        "SELECT",
        "RETURNING",
        "FROM",
        "WHERE",
        "SET",
        "INTO",
        "VALUES",
    ];
    let at = words
        .iter()
        .rposition(|word| clauses.contains(&word.as_str()))?;
    let copies = words[..at].iter().any(|word| word == "INTO");
    Some(words[at] == "RETURNING" || words[at] == "SELECT" && !copies)
}

fn takes_it_whole(before: &str, after: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    if before.ends_with(word) || before.ends_with('\'') || after.starts_with(word) {
        return false;
    }
    // `row.get("payload")`, `row.try_get::<Value, _>("payload")`
    if let (Some(call), true) = (before.strip_suffix("(\""), after.starts_with("\")")) {
        let name = call.rfind("::<").filter(|_| call.ends_with('>'));
        return call[..name.unwrap_or(call.len())].ends_with("get");
    }
    // One value of it, by a name that is written here.
    let path = after.split([',', ')', '"', ' ', '\n']).next().unwrap_or("");
    let one = (path.starts_with("->") || path.starts_with("#>")) && path.contains('\'');
    let (words, _) = statement_before(before);
    let listed = before.matches('"').count() % 2 == 1
        && (after.starts_with(',') || before.trim_end().ends_with(','));
    (!one || path.contains("recent_messages"))
        && words.last().is_none_or(|word| word != "AS")
        && is_given_back(&words).unwrap_or(listed)
}

fn takes_every_column(before: &str, after: &str) -> bool {
    let sql = [before.rsplit('"').next(), after.split('"').next()];
    let (words, inside) = statement_before(before);
    let every = ["SELECT", "RETURNING", ",", "."];
    every.iter().any(|end| before.trim_end().ends_with(end))
        && sql.iter().flatten().any(|part| part.contains("outbox"))
        && !inside
        && is_given_back(&words) == Some(true)
}

/// The functions of a file that do, or the file itself if it is done outside of them (in a constant).
fn readers(file: &str, text: &str) -> Vec<String> {
    if !takes_a_payload(text) {
        return Vec::new();
    }
    let mut lines: Vec<&str> = text.lines().collect();
    let mut found = Vec::new();
    for function in functions(text) {
        let own = lines[function.lines.clone()].join("\n");
        if takes_a_payload(&own) {
            found.push(function.name);
        }
        // What is left in the end is outside of every function.
        lines[function.lines].fill("");
    }
    let tests = lines.iter().position(|line| line.starts_with("mod tests"));
    let outside: Vec<&str> = lines[..tests.unwrap_or(lines.len())]
        .iter()
        .filter(|line| !line.trim_start().starts_with("//"))
        .copied()
        .collect();
    if takes_a_payload(&outside.join("\n")) {
        found.push(file.to_string());
    }
    found
}

/// The functions of a file that get a job from one of `SOURCES`.
fn callers(file: &str, text: &str) -> Vec<String> {
    let names: Vec<&str> = SOURCES
        .iter()
        .filter(|(name, place)| file.starts_with(place) && text.contains(name))
        .map(|(name, _)| *name)
        .collect();
    // The outbox's own functions are the first list.
    if names.is_empty() || file.starts_with("crates/momo-outbox/") {
        return Vec::new();
    }
    functions(text)
        .into_iter()
        .filter(|function| names.iter().any(|name| calls(&function.code, name)))
        .map(|function| function.name)
        .collect()
}

/// The last place where `code` calls `name`.
fn last_call(code: &str, name: &str) -> Option<usize> {
    code.rmatch_indices(name)
        .map(|(at, _)| at)
        .find(|at| calls(&code[at.saturating_sub(1)..], name))
}

/// What a function says it does about the window, held against its body.
fn broken(function: &str, code: &str, window: Window) -> Vec<String> {
    let Leaves { by, after, before } = window else {
        return Vec::new();
    };
    let Some(refreshed) = last_call(code, by) else {
        return vec![format!("{function} does not call {by}")];
    };
    let mut broken = Vec::new();
    for touches in after {
        match last_call(code, touches) {
            None => broken.push(format!("{function} does not call {touches} any more")),
            Some(at) if at > refreshed => {
                broken.push(format!("{function} calls {touches} after {by}"));
            }
            Some(_) => {}
        }
    }
    if let Some(sends) = before {
        if last_call(code, sends).is_none_or(|at| at < refreshed) {
            broken.push(format!("{function} does not call {sends} after {by}"));
        }
    }
    broken
}

fn differences(
    found: BTreeSet<(String, String)>,
    listed: BTreeSet<(String, String)>,
) -> Vec<String> {
    let new = found.difference(&listed);
    let gone = listed.difference(&found);
    new.map(|(file, name)| format!("{file}: {name} is not on the list"))
        .chain(gone.map(|(file, name)| format!("{file}: {name} is on the list and does not do it")))
        .collect()
}

fn listed<T>(list: &[(&str, &str, T)]) -> BTreeSet<(String, String)> {
    let names = list
        .iter()
        .map(|(file, name, _)| (file.to_string(), name.to_string()));
    let names: BTreeSet<(String, String)> = names.collect();
    assert_eq!(names.len(), list.len(), "one line for each function");
    names
}

#[test]
fn every_function_that_gets_at_a_queued_job_says_what_becomes_of_its_window() {
    let (mut read, mut got) = (BTreeSet::new(), BTreeSet::new());
    for (file, text) in sources() {
        read.extend(
            readers(&file, &text)
                .into_iter()
                .map(|name| (file.clone(), name)),
        );
        got.extend(
            callers(&file, &text)
                .into_iter()
                .map(|name| (file.clone(), name)),
        );
    }
    assert_eq!(
        differences(read, listed(READERS)),
        Vec::<String>::new(),
        "READERS"
    );
    assert_eq!(
        differences(got, listed(DOORS)),
        Vec::<String>::new(),
        "DOORS"
    );
}

#[test]
fn every_way_out_brings_the_window_up_to_date_last() {
    let mut wrong = Vec::new();
    for (file, name, window) in DOORS {
        let text = fs::read_to_string(root().join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
        let functions = functions(&text);
        let function = functions.iter().find(|function| function.name == *name);
        let function = function.unwrap_or_else(|| panic!("{file}: no {name}"));
        wrong.extend(broken(name, &function.code, *window));
        match window {
            GoesTo(next) => assert!(
                DOORS
                    .iter()
                    .any(|(_, door, does)| door == next && matches!(does, Leaves { .. })),
                "{name} gives a job to {next}, which is no way out"
            ),
            Stays(why) => assert!(!why.is_empty(), "{name}"),
            Leaves { .. } => {}
        }
    }
    assert_eq!(wrong, Vec::<String>::new());

    // The worker's own step is the one function of `momo-messaging`, in a transaction of its own.
    let step = "bins/momo-agent-worker/src/context_refresh.rs";
    let text = fs::read_to_string(root().join(step)).expect(step);
    assert!(
        functions(&text)
            .iter()
            .any(|function| function.name == "refresh_recent_messages"
                && calls(&function.code, REFRESH)),
        "{step}"
    );
}

/// What the two tests above would say about a new way out, and about one that forgets.
#[test]
fn a_new_way_out_and_one_that_forgets_are_seen() {
    let new = r#"
        /// claim_open_jobs_in_tx() in a comment is no call.
        fn quiet() { let _ = "claim_open_jobs_in_tx()"; }
        async fn jobs_peek(conn: &mut PgConnection) -> Vec<Value> {
            momo_outbox::list_claimable_hosted_jobs_in_tx(conn, ws, agent, 5).await
        }
        #[cfg(test)]
        mod tests {
            fn helper() { claim_open_jobs_in_tx(); }
        }
        async fn behind_the_tests(conn: &mut PgConnection) { claim_open_jobs_in_tx(conn).await; }
    "#;
    assert_eq!(callers(PORT, new), ["jobs_peek", "behind_the_tests"]);
    let elsewhere = "bins/momo-server/src/routes/new.rs";
    assert_eq!(callers(elsewhere, new), ["jobs_peek"]);

    let reader = r#"
        const ALL: &str = "SELECT payload FROM outbox";
        fn one_value() { let _ = "SELECT o.payload->>'run_id' FROM outbox o"; }
        fn whole() { let _ = "SELECT o.id, o.payload, o.created_at FROM outbox o"; }
        fn of_another_table() { let _ = "SELECT payload FROM approval"; }
    "#;
    assert_eq!(readers(elsewhere, reader), ["whole", elsewhere]);
    let taken = |code: &str| {
        let function = format!("fn reads(outbox: &str) {{ let _ = {code}; }}");
        readers(elsewhere, &function) == ["reads"]
    };
    for whole in [
        r#""SELECT payload FROM outbox""#,
        r#""SELECT id, payload FROM outbox WHERE id = $1""#,
        r#""SELECT o.id, o.payload FROM outbox o WHERE o.kind = 'agent_job'""#,
        r#""SELECT DISTINCT ON (o.partition_key) o.payload FROM outbox o""#,
        r#""SELECT (SELECT r.id FROM agent_run r WHERE r.id = $1), o.payload AS job FROM outbox o""#,
        r#""SELECT COALESCE(o.payload, '{}'::jsonb) FROM outbox o""#,
        r#""SELECT payload::text FROM outbox""#,
        r#""SELECT o.payload->'recent_messages' FROM outbox o""#,
        r#""SELECT o.payload #> '{recent_messages}' FROM outbox o""#,
        r#""SELECT o.payload->$2 FROM outbox o""#,
        r#""UPDATE outbox o SET status = 'done' WHERE o.id = $1 RETURNING o.id, o.payload""#,
        r#""INSERT INTO outbox (kind, payload) SELECT $1, $2 RETURNING payload""#,
        r#""WITH kept AS (INSERT INTO seen SELECT 1) SELECT o.payload FROM outbox o""#,
        r#""SELECT * FROM outbox WHERE id = $1""#,
        r#""SELECT r.id, o.* FROM outbox o JOIN agent_run r ON true""#,
        r#""UPDATE outbox SET status = 'done' RETURNING *""#,
        r#""o.id, o.payload, o.created_at""#,
        r#"row.try_get("payload")?"#,
        r#"row.get::<Value, _>("payload")"#,
        r#"row.try_get::<Option<Value>, _>("payload")?"#,
    ] {
        assert!(taken(whole), "{whole}");
    }
    for other in [
        r#""SELECT o.payload->>'run_id', o.payload->'signal' FROM outbox o""#,
        r#""SELECT lower(o.payload->>'run_id') FROM outbox o""#,
        r#""SELECT o.id FROM outbox o WHERE o.payload = $1 ORDER BY o.payload""#,
        r#""UPDATE outbox SET payload = $1, status = 'done' RETURNING id""#,
        r#""INSERT INTO outbox (id, payload, kind) VALUES ($1, $2, $3) RETURNING id""#,
        r#""INSERT INTO outbox (payload) SELECT o.payload FROM outbox o RETURNING id""#,
        r#""SELECT count(*) FROM outbox""#,
        r#""SELECT payload_kind, o.kind AS payload FROM outbox o""#,
        r#"json!({"kind": 1, "payload": 2})"#,
        r#"warn!("this payload does not decode")"#,
        "send(outbox, payload, 1)",
    ] {
        assert!(!taken(other), "{other}");
    }

    let door = Leaves {
        by: REFRESH,
        after: &["hold"],
        before: Some("send"),
    };
    let body = |calls: &[&str]| {
        let calls: Vec<String> = calls
            .iter()
            .map(|name| format!("{name}(conn).await?;"))
            .collect();
        format!("fn door() {{ {} }}", calls.join(" "))
    };
    assert_eq!(
        broken("door", &body(&["hold", REFRESH, "send"]), door),
        Vec::<String>::new()
    );
    for (calls, said) in [
        (
            vec!["hold", "send"],
            "door does not call refresh_context_windows_in_tx",
        ),
        (
            vec![REFRESH, "hold", "send"],
            "door calls hold after refresh_context_windows_in_tx",
        ),
        (
            vec!["hold", "send", REFRESH],
            "door does not call send after refresh_context_windows_in_tx",
        ),
        (vec![REFRESH, "send"], "door does not call hold any more"),
    ] {
        assert_eq!(broken("door", &body(&calls), door), [said]);
    }
}
