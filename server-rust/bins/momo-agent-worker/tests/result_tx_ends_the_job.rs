//! ADR-0245 CQ2-1, CQ-A 17 (#8097): **the transaction that writes a turn's result ends the turn's job, as its
//! last statement — and which functions those are is written down here.**
//!
//! There are fifteen, and nothing in the language says so: five of them neither end a run nor name it. One that
//! forgot to end the job would still work on every ordinary day, because the statement after the commit ends it
//! too; it would only answer twice on the day a worker dies in between. So this file holds the names itself, and
//! reads the worker's sources against them, both ways: each of the fifteen has to end the job before every way
//! out that is a result, and whatever else ends a run, raises a card or puts a job in line has to be one of the
//! fifteen or stand below with a reason. No database: it reads the sources.
//!
//! | test | what turns it red |
//! |---|---|
//! | `every_result_ends_its_job` | a name of the table gone; its transaction opened any other way; a way out that ends no job and is not in the table; a function that writes a result and is in neither table; a call of a statement that ends a job by its number alone; a job that is closed because the database refused its result, or a refusal nobody looks at (CQ2-8) |
//! | `the_eye_goes_on_after_the_card` | the eye put back before the card in any of the four that raise one (CQ2-7); a fifth that nobody has named |
//! | `the_reading_is_not_blind` | the reading itself: each of the fifteen with its last statement taken out, a new way out, a new function, an old statement, a refused result whose job is closed — each has to be found |

use std::path::{Path, PathBuf};

/// A transaction that writes a turn's result.
struct Result_ {
    file: &'static str,
    function: &'static str,
    /// What the ways out return that leave the job open, in the order they stand: after them the turn goes on,
    /// or another of these transactions follows and ends it. Closing the job there would leave the person
    /// without the sentence that was to come.
    open: &'static [&'static str],
    /// What it also has to call.
    needs: &'static [&'static str],
}

const RESULTS: [Result_; 15] = [
    // the answer of a turn, and the sentence of one that failed
    Result_ {
        file: "lib.rs",
        function: "commit_turn",
        open: &[],
        needs: &[],
    },
    // an agent's card; any other call of a tool goes on to run it
    Result_ {
        file: "lib.rs",
        function: "record_tool_call",
        open: &[
            "ToolDisposition::StepExhausted",
            "ToolDisposition::Refused",
            "ToolDisposition::Refused",
            "ToolDisposition::RunNow",
            "ToolDisposition::RunNow",
        ],
        needs: &[],
    },
    // three ways on: another attempt, the sentence that follows, or nothing
    Result_ {
        file: "lib.rs",
        function: "mark_run_failed",
        open: &[],
        needs: &["give_back_in_tx", "begin_claimed_job_in_tx"],
    },
    Result_ {
        file: "lib.rs",
        function: "mark_run_failed_with_usage",
        open: &[],
        needs: &[],
    },
    Result_ {
        file: "lib.rs",
        function: "mark_run_timed_out_with_usage",
        open: &[],
        needs: &[],
    },
    // the lines said without a model: a greeting, and why a turn may not run
    Result_ {
        file: "lib.rs",
        function: "commit_provider_required",
        open: &[],
        needs: &[],
    },
    Result_ {
        file: "lib.rs",
        function: "settle_refused_turn_as",
        open: &[],
        needs: &[],
    },
    // the team AI: its card (a refusal is followed by a sentence), and everything it says
    Result_ {
        file: "team_ai.rs",
        function: "run_team_ai_turn",
        open: &[],
        needs: &[],
    },
    Result_ {
        file: "team_ai.rs",
        function: "team_ai_finish",
        open: &[],
        needs: &[],
    },
    // …and that it has nothing to say, or that nobody asked it to
    Result_ {
        file: "team_ai/quiet.rs",
        function: "end_quietly",
        open: &[],
        needs: &[],
    },
    // its longer work: the result is the next step's job
    Result_ {
        file: "team_ai/task.rs",
        function: "team_ai_task_begin",
        open: &[
            "Began::Gone",
            "Began::Gone",
            "Began::Revoked",
            "Began::RoleOff",
            "Began::AlreadyExists",
            "Began::Busy",
            "Began::Busy",
        ],
        needs: &["emit_outbox"],
    },
    Result_ {
        file: "team_ai/task.rs",
        function: "team_ai_task_commit",
        open: &[
            "Committed::Gone",
            "Committed::Cancelled",
            "Committed::Revoked",
            "Committed::StepsExhausted",
            "Committed::Lost",
        ],
        needs: &["emit_outbox"],
    },
    Result_ {
        file: "team_ai/delegate.rs",
        function: "team_ai_delegation_begin",
        open: &[
            "Began::Gone",
            "Began::Gone",
            "Began::RoleOff",
            "Began::AlreadyExists",
            "Began::Busy",
            "Began::Busy",
        ],
        needs: &["emit_outbox"],
    },
    // the hosted door: its failure card, and its card (a refusal is followed by an ordinary answer)
    Result_ {
        file: "hosted_door.rs",
        function: "hosted_door_fail",
        open: &[],
        needs: &[],
    },
    Result_ {
        file: "hosted_door.rs",
        function: "hosted_door_land",
        open: &[],
        needs: &[],
    },
];

/// Functions that end a run, raise a card or put a job in line and are no turn's result, and why.
const BESIDE: [(&str, &str, &str); 9] = [
    (
        "lib.rs",
        "close_ineligible_resume_run_in_tx",
        "a resumed run whose agent is gone; part of the transaction that asks, whose caller ends the job",
    ),
    (
        "lib.rs",
        "emit_rail_frame",
        "a frame for the progress rail, never a job",
    ),
    (
        "cometto.rs",
        "settle_scripted_turn_in_tx",
        "part of settle_refused_turn_as",
    ),
    (
        "cometto.rs",
        "commit_scripted_welcome_in_tx",
        "part of commit_provider_required",
    ),
    (
        "a2a.rs",
        "route_a2a_mentions_with_shared_runner_in_tx",
        "the jobs of other agents' runs; part of commit_turn",
    ),
    (
        "team_ai/listen.rs",
        "give_it_a_turn",
        "the job of a turn that nobody called for, made by a loop that holds no job itself",
    ),
    (
        "partial.rs",
        "flush",
        "a slice for the progress rail, never a job",
    ),
    (
        "tool_exec.rs",
        "end_session_in_tx",
        "a tool that ran, told to the room; the turn goes on",
    ),
    (
        "tool_exec.rs",
        "spawn_session_in_tx",
        "a tool that ran, told to the room; the turn goes on",
    ),
];

/// Whoever calls one of these writes a result, or something very like one.
const WRITES_A_RESULT: [&str; 7] = [
    "finish_run_in_tx",
    "park_run_for_approval_in_tx",
    "commit_step_in_tx",
    "emit_outbox",
    "propose_with_avatar_in_tx",
    "propose_in_tx",
    "failure_card_in_tx",
];

/// The calls that end a job in the transaction they stand in.
const ENDS_THE_JOB: [&str; 4] = [
    "close_claimed_job_in_tx",
    "close_in_tx",
    "hold_turn_back_in_tx",
    "end_request_in_tx",
];

/// The transaction such a function opens: one that is undone when the job is not this claim's.
const RESULT_TX: &str = "with_result_tx";

/// Statements that end a job by its number, whoever holds it, and ledger rows that are written once per run.
const NOT_FOR_THE_WORKER: [&str; 4] = [
    "mark_done",
    "mark_failed",
    "requeue",
    "record_run_usage_in_tx",
];

/// The calls that end a job. Where a result was refused by the database none of them has any business: the person
/// has not been told, or the picture not shown, and the job has to go back for it.
const CLOSES_THE_JOB: [&str; 5] = [
    "settle",
    "settle_done",
    "settle_failed",
    "settle_claimed_job",
    "close_claimed_job_in_tx",
];

// --- reading ---------------------------------------------------------------------------------------

/// `text` with every comment, string and character literal blanked out, byte for byte in its place.
fn code(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = bytes.to_vec();
    let mut blank = |from: usize, to: usize| {
        for byte in &mut out[from..to.min(bytes.len())] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    };
    let find = |from: usize, needle: &[u8]| {
        bytes[from..]
            .windows(needle.len())
            .position(|part| part == needle)
            .map_or(bytes.len(), |at| from + at)
    };
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        let end = if rest.starts_with(b"//") {
            find(at, b"\n")
        } else if rest.starts_with(b"/*") {
            find(at, b"*/") + 2
        } else if rest.starts_with(b"r\"") || rest.starts_with(b"r#") {
            let hashes = rest[1..].iter().take_while(|byte| **byte == b'#').count();
            if rest.get(1 + hashes) != Some(&b'"') {
                at += 1;
                continue;
            }
            let close: Vec<u8> = std::iter::once(b'"')
                .chain(std::iter::repeat_n(b'#', hashes))
                .collect();
            find(at + 2 + hashes, &close) + close.len()
        } else if rest[0] == b'"' {
            let mut end = at + 1;
            while end < bytes.len() && bytes[end] != b'"' {
                end += if bytes[end] == b'\\' { 2 } else { 1 };
            }
            end + 1
        } else if rest.starts_with(b"'\\") {
            find(at + 3, b"'") + 1
        } else if rest[0] == b'\'' && text[at + 1..].chars().nth(1) == Some('\'') {
            find(at + 1, b"'") + 1
        } else {
            at += 1;
            continue;
        };
        blank(at, end);
        at = end;
    }
    String::from_utf8(out).expect("only whole characters are blanked")
}

/// The end of the bracket that opens at `open`, itself included.
fn closing(code: &str, open: usize) -> usize {
    let mut depth = 0i32;
    for (at, byte) in code.bytes().enumerate().skip(open) {
        match byte {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
    }
    code.len()
}

/// `code` without what is only compiled for tests.
fn shipped(code: &str) -> String {
    let mut out = code.to_string();
    let mut from = 0;
    while let Some(found) = out[from..].find("#[cfg(test)]") {
        let start = from + found;
        let body = start + "#[cfg(test)]".len();
        let end = match out[body..].find(['{', ';']) {
            Some(at) if out.as_bytes()[body + at] == b'{' => closing(&out, body + at),
            Some(at) => body + at + 1,
            None => out.len(),
        };
        let nothing: String = out[start..end]
            .chars()
            .map(|c| if c == '\n' { '\n' } else { ' ' })
            .collect();
        out.replace_range(start..end, &nothing);
        from = end;
    }
    out
}

struct Function<'a> {
    name: &'a str,
    /// The body, braces included, as a range of the source.
    body: std::ops::Range<usize>,
}

fn is_name(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Every function of `code`, those inside others too.
fn functions(code: &str) -> Vec<Function<'_>> {
    let bytes = code.as_bytes();
    let mut found = Vec::new();
    for (at, _) in code.match_indices("fn ") {
        if at > 0 && is_name(bytes[at - 1]) {
            continue;
        }
        let start = at + 3;
        let length = bytes[start..]
            .iter()
            .take_while(|byte| is_name(**byte))
            .count();
        if length == 0 {
            continue; // the type of a function
        }
        let mut open = start + length;
        while open < bytes.len() && bytes[open] != b'{' && bytes[open] != b';' {
            open = if bytes[open] == b'(' || bytes[open] == b'[' {
                closing(code, open)
            } else {
                open + 1
            };
        }
        if bytes.get(open) == Some(&b'{') {
            found.push(Function {
                name: &code[start..start + length],
                body: open..closing(code, open),
            });
        }
    }
    found
}

/// Where `name` is called in `code` (a longer name that ends with it is another function).
fn calls(code: &str, name: &str) -> Vec<usize> {
    let bytes = code.as_bytes();
    code.match_indices(name)
        .map(|(at, _)| at)
        .filter(|at| *at == 0 || !is_name(bytes[at - 1]))
        .filter(|at| bytes.get(at + name.len()) == Some(&b'('))
        .collect()
}

/// The ways out of a transaction that commit it: what each returns, and whether the statement before it ends
/// the job.
fn ways_out(tx: &str) -> Vec<(String, bool)> {
    let mut ends: Vec<usize> = tx
        .match_indices("return Ok(")
        .map(|(at, _)| at + "return ".len())
        .collect();
    // the value the transaction falls out with
    if let Some(last) = tx.rfind("Ok(") {
        let after = closing(tx, last + 2);
        let falls = tx[after..]
            .chars()
            .all(|c| c.is_whitespace() || "})".contains(c));
        if falls && !ends.contains(&last) {
            ends.push(last);
        }
    }
    ends.into_iter()
        .map(|at| {
            let value = &tx[at + 3..closing(tx, at + 2) - 1];
            let name: String = value
                .chars()
                .take_while(|c| c.is_alphanumeric() || "_:".contains(*c))
                .collect();
            let before = tx[..at].trim_end().trim_end_matches("return").trim_end();
            let before = before.trim_end_matches(|c: char| c == '}' || c.is_whitespace());
            let statement = before.trim_end_matches(';');
            let statement = &statement[statement.rfind(';').map_or(0, |at| at + 1)..];
            let ended = ENDS_THE_JOB
                .iter()
                .any(|name| !calls(statement, name).is_empty());
            (name, ended)
        })
        .collect()
}

/// What the arm of a `match` does whose pattern ends at `end`; `None` when something else ends there.
fn arm(code: &str, end: usize) -> Option<&str> {
    let after = code[end..].trim_start().strip_prefix("=>")?.trim_start();
    let from = code.len() - after.len();
    if after.starts_with('{') {
        return Some(&code[from..closing(code, from)]);
    }
    let mut at = from;
    while let Some(byte) = code.as_bytes().get(at) {
        at = match byte {
            b',' | b'}' => break,
            b'(' | b'[' | b'{' => closing(code, at),
            _ => at + 1,
        };
    }
    Some(&code[from..at])
}

/// Everything that is wrong with `sources` — (file, text) — in the light of the tables above.
fn faults(sources: &[(String, String)]) -> Vec<String> {
    let read: Vec<(&str, String)> = sources
        .iter()
        .map(|(file, text)| (file.as_str(), shipped(&code(text))))
        .collect();
    let mut faults = Vec::new();

    for result in &RESULTS {
        let who = format!("{}: {}", result.file, result.function);
        let Some(code) = read.iter().find(|(file, _)| *file == result.file) else {
            faults.push(format!("{who}: no such file"));
            continue;
        };
        let code = &code.1;
        let named: Vec<Function<'_>> = functions(code)
            .into_iter()
            .filter(|function| function.name == result.function)
            .collect();
        let [function] = named.as_slice() else {
            faults.push(format!("{who}: {} functions of that name", named.len()));
            continue;
        };
        let body = &code[function.body.clone()];
        let opened = calls(body, RESULT_TX);
        let [opened] = opened.as_slice() else {
            faults.push(format!(
                "{who}: opens {} transactions with {RESULT_TX}",
                opened.len()
            ));
            continue;
        };
        let tx = &body[*opened..closing(body, opened + RESULT_TX.len())];
        for needed in result.needs {
            if calls(tx, needed).is_empty() {
                faults.push(format!("{who}: does not call {needed}"));
            }
        }
        let ways = ways_out(tx);
        let open: Vec<&str> = ways
            .iter()
            .filter(|(_, ended)| !ended)
            .map(|(value, _)| value.as_str())
            .collect();
        if open != result.open {
            faults.push(format!(
                "{who}: these ways out leave the job open: {open:?}; the table says {:?}",
                result.open
            ));
        }
        let ended = ENDS_THE_JOB.iter().any(|name| !calls(tx, name).is_empty());
        if ways.is_empty() || !ended {
            faults.push(format!("{who}: never ends the job"));
        }
    }

    let mut beside: Vec<(&str, &str)> = BESIDE
        .iter()
        .map(|(file, name, _)| (*file, *name))
        .collect();
    for (file, code) in &read {
        let functions = functions(code);
        // the innermost function around a call
        let around = |at: usize| {
            functions
                .iter()
                .filter(|function| function.body.contains(&at))
                .min_by_key(|function| function.body.len())
                .map_or("(no function)", |function| function.name)
        };
        for name in WRITES_A_RESULT.iter().chain([&RESULT_TX]) {
            for at in calls(code, name) {
                let function = around(at);
                if function == *name {
                    continue; // where it is written
                }
                let known = RESULTS
                    .iter()
                    .any(|result| result.file == *file && result.function == function);
                if known {
                    continue;
                }
                if BESIDE.iter().any(|(f, n, _)| f == file && *n == function) {
                    beside.retain(|entry| *entry != (*file, function));
                    continue;
                }
                faults.push(format!(
                    "{file}: {function} calls {name}: is it a turn's result? Then it ends the job and stands \
                     in RESULTS; if not, it stands in BESIDE with a reason"
                ));
            }
        }
        for name in NOT_FOR_THE_WORKER {
            for at in calls(code, name) {
                faults.push(format!("{file}: {} calls {name}", around(at)));
            }
        }
        for (at, _) in code.match_indices("Err(JobTxError::Db(") {
            let arm = arm(code, closing(code, at + 3)).unwrap_or_default();
            if CLOSES_THE_JOB
                .iter()
                .any(|name| !calls(arm, name).is_empty())
            {
                faults.push(format!(
                    "{file}: {} closes a job whose result was refused",
                    around(at)
                ));
            }
        }
        for (at, _) in code.match_indices("Err(JobTxError::NotMine)") {
            let made = code[..at].trim_end().ends_with("return");
            let body = functions
                .iter()
                .filter(|function| function.body.contains(&at))
                .min_by_key(|function| function.body.len())
                .map_or("", |function| &code[function.body.clone()]);
            if !made && !body.contains("JobTxError::Db(") {
                faults.push(format!(
                    "{file}: {} does not say what becomes of a refused result",
                    around(at)
                ));
            }
        }
    }
    for (file, name) in beside {
        faults.push(format!(
            "{file}: {name} is in BESIDE and writes nothing of the kind"
        ));
    }
    faults
}

/// Who raises a card and marks the asker's message as taken, in one transaction (CQ2-7, CQ-A 24). The card's line
/// takes the channel's counter and the eye locks the message; whoever answers that message at the same moment has
/// the counter already and needs the message. With the eye before the card each waits for the other. One of the four
/// is raced for real in `turn_concurrency_pg`; the others are held here.
const CARD_THEN_EYE: [(&str, &str); 4] = [
    (
        "bins/momo-server/src/routes/agent_port_tools.rs",
        "action_propose",
    ),
    (
        "crates/momo-workspace-actions/src/hosted_expression.rs",
        "propose_in_tx",
    ),
    (
        "crates/momo-workspace-actions/src/team_ai.rs",
        "propose_with_avatar_in_tx",
    ),
    (
        "crates/momo-workspace-actions/src/team_ai_set.rs",
        "propose_set_in_tx",
    ),
];

const CARD: &str = "attach_request_message_in_tx";
const EYE: &str = "on_run_taken_in_tx";

/// What is wrong with the order of cards and eyes in `sources`.
fn eyes_before_cards(sources: &[(String, String)]) -> Vec<String> {
    let mut faults = Vec::new();
    let mut found = Vec::new();
    for (file, text) in sources {
        if calls(text, EYE).is_empty() || calls(text, CARD).is_empty() {
            continue;
        }
        let code = shipped(&code(text));
        for function in functions(&code) {
            let body = &code[function.body.clone()];
            let (eyes, cards) = (calls(body, EYE), calls(body, CARD));
            let (Some(eye), Some(card)) = (eyes.first(), cards.last()) else {
                continue;
            };
            found.push(format!("{file}: {}", function.name));
            if eye < card {
                faults.push(format!(
                    "{file}: {}: the eye before the card",
                    function.name
                ));
            }
        }
    }
    found.sort_unstable();
    if found != CARD_THEN_EYE.map(|(file, function)| format!("{file}: {function}")) {
        faults.push(format!("these raise a card and put the eye on: {found:?}"));
    }
    faults
}

/// The sources of everything that raises a card: (path below the workspace, text).
fn sources_with_cards() -> Vec<(String, String)> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("the workspace");
    [
        "bins/momo-agent-worker/src",
        "bins/momo-server/src",
        "crates/momo-agent/src",
        "crates/momo-workspace-actions/src",
    ]
    .iter()
    .flat_map(|below| {
        sources_of(&workspace.join(below))
            .into_iter()
            .map(move |(file, text)| (format!("{below}/{file}"), text))
    })
    .collect()
}

#[test]
fn the_eye_goes_on_after_the_card() {
    let sources = sources_with_cards();
    assert_eq!(eyes_before_cards(&sources), Vec::<String>::new());
    // …and one that is put back is seen
    for (file, function) in CARD_THEN_EYE {
        let mut back = sources.clone();
        let text = &mut back
            .iter_mut()
            .find(|(name, _)| name == file)
            .expect("the file")
            .1;
        let from = text.find(&format!("fn {function}(")).expect("the function");
        let swapped = text[from..]
            .replacen(CARD, "a_card", 1)
            .replacen(EYE, CARD, 1)
            .replacen("a_card", EYE, 1);
        text.replace_range(from.., &swapped);
        assert_eq!(
            eyes_before_cards(&back),
            [format!("{file}: {function}: the eye before the card")]
        );
    }
}

/// The worker's sources: (path below `src`, text).
fn sources() -> Vec<(String, String)> {
    sources_of(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"))
}

/// The sources below `src`: (path below it, text).
fn sources_of(src: &Path) -> Vec<(String, String)> {
    fn walk(dir: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("the worker's sources") {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                walk(&path, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                found.push(path);
            }
        }
    }
    let mut found = Vec::new();
    walk(src, &mut found);
    found.sort();
    found
        .into_iter()
        .map(|path| {
            let text = std::fs::read_to_string(&path).expect("a source");
            let file = path.strip_prefix(src).expect("below src");
            (file.to_string_lossy().into_owned(), text)
        })
        .collect()
}

#[test]
fn every_result_ends_its_job() {
    let faults = faults(&sources());
    assert!(faults.is_empty(), "{faults:#?}");
}

/// The sources with `change` made to the body of one function.
fn with(file: &str, function: &str, change: impl Fn(&str) -> String) -> Vec<(String, String)> {
    let mut sources = sources();
    let text = &mut sources
        .iter_mut()
        .find(|(name, _)| name == file)
        .expect("the file")
        .1;
    let body = {
        let read = shipped(&code(text));
        let body = functions(&read)
            .into_iter()
            .find(|found| found.name == function)
            .expect("the function")
            .body;
        body
    };
    let changed = change(&text[body.clone()]);
    assert_ne!(
        changed,
        text[body.clone()],
        "{file}: {function}: nothing was changed"
    );
    text.replace_range(body, &changed);
    sources
}

#[test]
fn the_reading_is_not_blind() {
    let found = |sources: &[(String, String)], what: &str, wanted: &str| {
        let faults = faults(sources);
        assert!(
            faults.iter().any(|fault| fault.contains(wanted)),
            "{what} went unseen: {faults:#?}"
        );
    };

    // each of the fifteen, with the statement that ends its job taken out
    for result in &RESULTS {
        let without = with(result.file, result.function, |body| {
            ENDS_THE_JOB.iter().fold(body.to_string(), |body, name| {
                body.replace(&format!("{name}("), "say_nothing(")
            })
        });
        found(
            &without,
            result.function,
            &format!(": {}: never ends the job", result.function),
        );
    }
    // …each opened as an ordinary transaction, which nobody undoes when the job is lost
    for result in &RESULTS {
        let ordinary = with(result.file, result.function, |body| {
            body.replace(&format!("{RESULT_TX}("), "with_tenant_tx(")
        });
        found(
            &ordinary,
            result.function,
            &format!(": {}: opens 0 transactions", result.function),
        );
    }
    // the three ways on after a failure are three
    for way in ["give_back_in_tx", "begin_claimed_job_in_tx"] {
        let without = with("lib.rs", "mark_run_failed", |body| {
            body.replace(&format!("{way}("), "say_nothing(")
        });
        found(
            &without,
            way,
            &format!("mark_run_failed: does not call {way}"),
        );
    }
    // a new way out that forgets the job
    let hurried = with("lib.rs", "commit_turn", |body| {
        body.replacen(
            "let mut props = props;",
            "if props.is_null() { return Ok(TurnCommit::Suppressed(\"in a hurry\")); } let mut props = props;",
            1,
        )
    });
    found(
        &hurried,
        "a new way out",
        "commit_turn: these ways out leave the job open: [\"TurnCommit::Suppressed\"]",
    );
    // a sentence follows a refused start, and the job must not be over by then
    let eager = with("team_ai/task.rs", "team_ai_task_begin", |body| {
        body.replacen(
            "return Ok(Began::RoleOff);",
            "close_claimed_job_in_tx(conn, &claim, JobEnd::Done, None).await?; return Ok(Began::RoleOff);",
            1,
        )
    });
    found(
        &eager,
        "a job closed too early",
        "team_ai_task_begin: these ways out leave the job open",
    );

    // a refused result whose job is closed all the same, or that nobody looks at (CQ2-8)
    let silent = with("lib.rs", "write_failure_turn", |body| {
        body.replace("self.leave_end(", "self.settle_failed(")
    });
    found(
        &silent,
        "a sentence that is never said",
        "lib.rs: write_failure_turn closes a job whose result was refused",
    );
    let short = with("lib.rs", "after_closing", |body| {
        body.replace("Err(JobTxError::Db(_)) =>", "Err(_) =>")
    });
    found(
        &short,
        "an error nobody names",
        "lib.rs: after_closing does not say what becomes of a refused result",
    );

    // a new function, in a new file
    for name in WRITES_A_RESULT {
        let mut more = sources();
        more.push((
            "newcomer.rs".to_string(),
            format!("async fn say_so(conn: &mut PgConnection) {{ {name}(conn).await }}"),
        ));
        found(&more, name, &format!("newcomer.rs: say_so calls {name}"));
    }
    // an old statement, back again
    for name in NOT_FOR_THE_WORKER {
        let mut more = sources();
        more.push((
            "newcomer.rs".to_string(),
            format!("async fn put_back(pool: &PgPool) {{ {name}(pool, 1).await }}"),
        ));
        found(&more, name, &format!("newcomer.rs: put_back calls {name}"));
    }
    // and what only looks like one: a comment, a string, a test
    let mut more = sources();
    more.push((
        "newcomer.rs".to_string(),
        "/// calls `finish_run_in_tx(`\nfn quiet() { let _ = \"finish_run_in_tx(\"; }\n\
         #[cfg(test)]\nmod tests { fn loud() { finish_run_in_tx(); } }\n"
            .to_string(),
    ));
    assert_eq!(faults(&more), Vec::<String>::new());
}
