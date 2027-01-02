//! ADR-0241 D6 (#8175) — may somebody say something new in this DM?
//!
//! Two people one of whom blocked the other, somebody who is suspended, somebody who left: a DM with nobody else in it
//! takes nothing new, and every one of these answers with the same word, [`DM_UNAVAILABLE_CODE`]. Nobody is told which it is.
//!
//! **One judgment.** [`dm_unavailable_in_tx`] is asked by every way in and by whatever tells an app that the way is shut, so
//! the two cannot disagree. The ways in are written down in `dm-unavailable-write-entries.json` beside this crate, each with
//! who writes there and what becomes of it; the tests at the end of this file read the sources and fail when one is missing.
//!
//! **Only DMs are asked about.** Whether a channel is one comes with the look at its archive flag
//! ([`crate::archive_guard::channel_door_in_tx`]), so a message to a channel costs no question more than before. Whoever asks
//! about a room of either kind pays one look at its row for a channel: its seats are not counted.
//!
//! **After a block is answered nothing new lands.** `dm_blocked` holds the lock of the two people, shared, until the caller's
//! transaction ends; a block takes the same lock alone before it writes its row (migration 340). The promise is about blocks:
//! a line that overlaps somebody leaving or being suspended may still land. A transaction that allocates a `seq` takes the
//! channel's counter first and asks then, as `insert_message_in_tx` does ([`dm_unavailable_before_a_line_in_tx`]).
//!
//! **Whose line is left out, and what ends.** A line that only tells of something is left out and the rest is done: the
//! `*_or_skip_in_tx` senders answer `None`. An agent's turn asks before it writes anything, and is over: its run is
//! `cancelled` with [`DM_UNAVAILABLE_CODE`], and a message it was writing stands with the words it has.

use momo_db::{DbError, PgConnection};
use sqlx::Row;
use uuid::Uuid;

/// The one word for it: `error.code`, the reason of a run that ended because of it, audit rows and logs.
pub const DM_UNAVAILABLE_CODE: &str = "dm_unavailable";

/// The sentence that rides [`DM_UNAVAILABLE_CODE`].
pub const DM_UNAVAILABLE_MESSAGE: &str = "nothing new can be said in this conversation right now";

/// Who is about to write. A 1:1 whose other side left still takes the lines of the server and of agents: the work that was
/// under way there ends in it. Everything else is the same for everybody.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DmWriter {
    /// Somebody's own words, or something only a person starts.
    Person,
    /// An agent, or a line the server writes, also one that carries a person's name.
    AgentOrServer,
}

/// What decides it, read in one statement. Everybody counted here is seated in the room and not deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Room {
    /// Active people. Agents are never counted, whoever they belong to.
    people: i64,
    /// Everybody: people, suspended ones too, and agents.
    seats: i64,
    /// A person who sits here is suspended, or somebody whose own agent sits here is.
    somebody_is_away: bool,
    /// Made as a group, or grew into one.
    is_group: bool,
    /// `dm_blocked`: the two people here, or the one person and somebody whose agent sits here.
    blocked: bool,
}

/// `dm_blocked` looks at one or two people only, and it is asked here for the same rooms. The rest of the statement reads
/// what was there when it began; the function reads again after it waited.
const ROOM_SQL: &str = "\
    WITH room AS MATERIALIZED ( \
      SELECT c.id, dm_is_group(c) AS is_group FROM channel c \
       WHERE c.workspace_id = $1 AND c.id = $2 AND c.kind = 'dm' \
    ), seated AS MATERIALIZED ( \
      SELECT m.kind = 'human' AS person, m.status, \
             m.kind = 'agent' AND EXISTS ( \
               SELECT 1 FROM agent a \
                 JOIN member o ON o.workspace_id = a.workspace_id AND o.id = a.owner_human_id \
                WHERE a.workspace_id = m.workspace_id AND a.member_id = m.id \
                  AND a.classification = 'personal' AND o.status = 'suspended' AND o.deleted_at IS NULL) AS owner_is_away \
        FROM membership s \
        JOIN member m ON m.workspace_id = s.workspace_id AND m.id = s.member_id \
       WHERE s.workspace_id = $1 AND s.channel_id = (SELECT id FROM room) AND s.left_at IS NULL \
         AND m.status <> 'deleted' AND m.deleted_at IS NULL \
    ), counted AS MATERIALIZED ( \
      SELECT count(*) AS seats, \
             count(*) FILTER (WHERE person AND status = 'active') AS people, \
             COALESCE(bool_or(owner_is_away OR (person AND status = 'suspended')), false) AS somebody_is_away \
        FROM seated \
    ) \
    SELECT n.people, n.seats, n.somebody_is_away, room.is_group, \
           CASE WHEN n.people IN (1, 2) THEN momo_block_private.dm_blocked($1, $2) ELSE false END AS blocked \
      FROM room CROSS JOIN counted n";

/// Whether this DM takes nothing new from `by` (ADR-0241 D6). `false` for a channel and for an id that names nothing.
///
/// Runs in a transaction bound to `workspace_id`; an unbound one is an error and not "open". The pair's lock stays with the
/// transaction, so what it writes afterwards is written before any block of these two is answered.
pub async fn dm_unavailable_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    by: DmWriter,
) -> Result<bool, DbError> {
    let row = sqlx::query(ROOM_SQL)
        .bind(workspace_id)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(false);
    };
    let room = Room {
        people: row.try_get("people")?,
        seats: row.try_get("seats")?,
        somebody_is_away: row.try_get("somebody_is_away")?,
        is_group: row.try_get("is_group")?,
        blocked: row.try_get("blocked")?,
    };
    Ok(takes_nothing_new(room, by))
}

/// [`dm_unavailable_in_tx`] for the conversation an agent's run speaks in. `false` for a channel, and for an id that names no
/// run.
pub async fn dm_unavailable_to_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let dm: Option<Uuid> = sqlx::query_scalar(
        "SELECT c.id FROM agent_run r \
           JOIN channel c ON c.workspace_id = r.workspace_id AND c.id = r.channel_id \
          WHERE r.workspace_id = $1 AND r.id = $2 AND c.kind = 'dm'",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    match dm {
        Some(channel_id) => {
            dm_unavailable_in_tx(conn, workspace_id, channel_id, DmWriter::AgentOrServer).await
        }
        None => Ok(false),
    }
}

/// Why a room takes nothing new from an agent whose turn has something to say there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomShut {
    /// An archived public or private channel ([`crate::archive_guard`]).
    Archived,
    /// A DM that takes nothing new.
    DmUnavailable,
}

/// Both doors of a room, for whoever goes on to write no line there. One look at its row is all a channel is asked.
pub async fn room_shut_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    by: DmWriter,
) -> Result<Option<RoomShut>, DbError> {
    let door = crate::archive_guard::channel_door_in_tx(&mut *conn, channel_id).await?;
    if door.archived {
        return Ok(Some(RoomShut::Archived));
    }
    let shut = door.dm && dm_unavailable_in_tx(conn, workspace_id, channel_id, by).await?;
    Ok(shut.then_some(RoomShut::DmUnavailable))
}

/// [`room_shut_in_tx`] for a transaction that goes on to write a line here if it may. In a DM the channel's counter is taken
/// first (ADR-0245 CQ2-7): whoever is leaving has left or is still there, and nobody waits for this transaction and holds what
/// it needs. A channel's counter is left for the line itself.
pub async fn room_shut_before_a_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    by: DmWriter,
) -> Result<Option<RoomShut>, DbError> {
    let door = crate::archive_guard::channel_door_in_tx(&mut *conn, channel_id).await?;
    if door.archived {
        return Ok(Some(RoomShut::Archived));
    }
    if !door.dm {
        return Ok(None);
    }
    crate::message::lock_channel_counter_in_tx(&mut *conn, channel_id).await?;
    let shut = dm_unavailable_in_tx(conn, workspace_id, channel_id, by).await?;
    Ok(shut.then_some(RoomShut::DmUnavailable))
}

/// [`room_shut_before_a_line_in_tx`] for whoever leaves the archive to the message spine, which refuses there.
pub async fn dm_unavailable_before_a_line_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    by: DmWriter,
) -> Result<bool, DbError> {
    let shut = room_shut_before_a_line_in_tx(conn, workspace_id, channel_id, by).await?;
    Ok(shut == Some(RoomShut::DmUnavailable))
}

/// Why a run is over whose conversation takes nothing new: `agent_run.error`. The one word, and its one sentence.
pub fn dm_unavailable_run_error() -> serde_json::Value {
    serde_json::json!({"code": DM_UNAVAILABLE_CODE, "reason": DM_UNAVAILABLE_MESSAGE})
}

/// [`dm_unavailable_in_tx`] for a write that names its author and not who they are.
pub(crate) async fn dm_unavailable_to_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    author_member_id: Uuid,
) -> Result<bool, DbError> {
    let person: Option<bool> =
        sqlx::query_scalar("SELECT kind = 'human' FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(author_member_id)
            .fetch_optional(&mut *conn)
            .await?;
    let by = match person {
        Some(false) => DmWriter::AgentOrServer,
        _ => DmWriter::Person,
    };
    dm_unavailable_in_tx(conn, workspace_id, channel_id, by).await
}

/// The table of ADR-0241 D6, row by row.
fn takes_nothing_new(room: Room, by: DmWriter) -> bool {
    match room.people {
        3.. => false,
        2 => room.blocked,
        // Whether the one who is away had blocked anybody must not show, so it is shut either way and for every writer.
        _ if room.somebody_is_away => true,
        // The other side of a 1:1 left, or the agent it was with was removed.
        1 if room.seats == 1 && !room.is_group => by == DmWriter::Person,
        _ => room.blocked,
    }
}

/// Whether `member_id` may not put one of `others` into a new group: a row of `member_block` is between them, whoever wrote
/// it. Never which one. That two of the others are apart is not asked: a refusal would tell the person who picked them.
pub(crate) async fn may_not_gather_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    others: &[Uuid],
) -> Result<bool, DbError> {
    Ok(
        sqlx::query_scalar("SELECT momo_block_private.blocked_with_any($1, $2, $3)")
            .bind(workspace_id)
            .bind(member_id)
            .bind(others)
            .fetch_one(&mut *conn)
            .await?,
    )
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};

    use serde_json::Value;

    use super::*;

    const EMPTY: Room = Room {
        people: 1,
        seats: 2,
        somebody_is_away: false,
        is_group: false,
        blocked: false,
    };

    /// ADR-0241 D6, the five rows. The PG suite (`dm_unavailable_pg`) seats real people for each of them.
    #[test]
    fn the_table_row_by_row() {
        use DmWriter::{AgentOrServer, Person};
        let blocked = Room {
            blocked: true,
            ..EMPTY
        };
        let away = Room {
            somebody_is_away: true,
            ..EMPTY
        };
        let alone = Room { seats: 1, ..EMPTY };
        let rows = [
            (
                "three people",
                Room {
                    people: 3,
                    seats: 3,
                    blocked: true,
                    somebody_is_away: true,
                    ..EMPTY
                },
                false,
                false,
            ),
            ("two people", Room { people: 2, ..EMPTY }, false, false),
            (
                "two people, one blocked the other",
                Room {
                    people: 2,
                    ..blocked
                },
                true,
                true,
            ),
            (
                "two people and somebody who is away",
                Room {
                    people: 2,
                    seats: 3,
                    ..away
                },
                false,
                false,
            ),
            ("me and somebody who is away", away, true, true),
            (
                "nobody but somebody who is away",
                Room { people: 0, ..away },
                true,
                true,
            ),
            ("me, the other side left", alone, true, false),
            (
                "me, everybody left the group",
                Room {
                    is_group: true,
                    ..alone
                },
                false,
                false,
            ),
            ("me and an agent", EMPTY, false, false),
            (
                "me and an agent of somebody I am apart from",
                blocked,
                true,
                true,
            ),
            ("agents only", Room { people: 0, ..EMPTY }, false, false),
        ];
        for (what, room, person, other) in rows {
            assert_eq!(takes_nothing_new(room, Person), person, "{what}: a person");
            assert_eq!(
                takes_nothing_new(room, AgentOrServer),
                other,
                "{what}: an agent or the server"
            );
        }
    }

    #[test]
    fn the_word_says_nothing_of_the_reason() {
        for text in [DM_UNAVAILABLE_CODE, DM_UNAVAILABLE_MESSAGE] {
            for told in ["block", "차단", "suspend", "left", "delete"] {
                assert!(!text.contains(told), "{text}: {told}");
            }
        }
    }

    /// Every place that writes into a room, and what it does where nothing new is taken.
    const ENTRIES: &str = include_str!("../dm-unavailable-write-entries.json");

    fn sources() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }

    fn rust_files(dir: &Path, into: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).expect("a folder").flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_files(&path, into);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                into.push(path);
            }
        }
    }

    fn function_named_on(line: &str) -> Option<&str> {
        let mut rest = line.trim_start();
        for word in [
            "pub(crate) ",
            "pub(super) ",
            "pub ",
            "const ",
            "async ",
            "unsafe ",
        ] {
            rest = rest.strip_prefix(word).unwrap_or(rest);
        }
        let rest = rest.strip_prefix("fn ")?;
        let end = rest.find(|c: char| !c.is_alphanumeric() && c != '_')?;
        Some(&rest[..end])
    }

    /// How often one of the listed functions is called on this line, or one of the listed statements begins there.
    fn writes_on(line: &str, calls: &[String], statements: &[String]) -> usize {
        let part_of_a_name = |c: char| c.is_alphanumeric() || c == '_';
        let called = |name: &String| {
            line.match_indices(&format!("{name}("))
                .filter(|(at, _)| {
                    let before = &line[..*at];
                    !before.ends_with(part_of_a_name) && !before.ends_with("fn ")
                })
                .count()
        };
        calls.iter().map(called).sum::<usize>()
            + statements
                .iter()
                .map(|s| line.matches(s.as_str()).count())
                .sum::<usize>()
    }

    type Sites = BTreeMap<String, BTreeMap<String, usize>>;

    /// The places in `text`, by the function they are in. Comments and the tests at the end of a file do not write.
    fn places(text: &str, calls: &[String], statements: &[String]) -> BTreeMap<String, usize> {
        let (mut found, mut inside, mut in_tests, mut before) = (BTreeMap::new(), "?", false, "");
        for line in text.lines() {
            if in_tests {
                in_tests = line != "}";
                continue;
            }
            let tests_begin =
                before.trim() == "#[cfg(test)]" && line.starts_with("mod ") && line.ends_with('{');
            before = line;
            if tests_begin {
                in_tests = true;
                continue;
            }
            if line.trim_start().starts_with("//") {
                continue;
            }
            inside = function_named_on(line).unwrap_or(inside);
            let writes = writes_on(line, calls, statements);
            if writes > 0 {
                *found.entry(inside.to_string()).or_default() += writes;
            }
        }
        found
    }

    fn words(value: &Value) -> Vec<String> {
        serde_json::from_value(value.clone()).expect("a list of words")
    }

    /// The function `name` in `text`, from its line to the brace that closes it.
    fn body_of<'a>(text: &'a str, name: &str) -> &'a str {
        let start = text
            .find(&format!("fn {name}("))
            .or_else(|| text.find(&format!("fn {name}<")))
            .unwrap_or_else(|| panic!("no fn {name}"));
        let end = text[start..]
            .find("\n}\n")
            .map_or(text.len(), |at| start + at);
        &text[start..end]
    }

    /// ADR-0241 D6 (#8175): a new way to write into a room is red until it is in the list, with what it does where nothing
    /// new is taken. So is one that is gone from the sources and not from the list.
    #[test]
    fn every_place_that_writes_into_a_room_is_in_the_list() {
        let list: Value = serde_json::from_str(ENTRIES).expect("the list");
        let scan = &list["scan"];
        let (calls, statements) = (words(&scan["calls"]), words(&scan["statements"]));
        let mut files = Vec::new();
        for part in ["bins", "crates"] {
            rust_files(&sources().join(part), &mut files);
        }
        let mut found = Sites::new();
        for path in files {
            let name = path
                .strip_prefix(sources())
                .expect("a source")
                .to_string_lossy()
                .replace('\\', "/");
            if !name.contains("/src/") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("a source");
            let places = places(&text, &calls, &statements);
            if !places.is_empty() {
                found.insert(name, places);
            }
        }
        let listed: BTreeMap<String, BTreeMap<String, Vec<String>>> =
            serde_json::from_value(scan["sites"].clone()).expect("the places");
        let counted: Sites = listed
            .iter()
            .map(|(file, places)| {
                (
                    file.clone(),
                    places
                        .iter()
                        .map(|(f, ids)| (f.clone(), ids.len()))
                        .collect(),
                )
            })
            .collect();
        let of = |sites: &Sites, file: &str, function: &str| {
            sites
                .get(file)
                .and_then(|places| places.get(function))
                .copied()
                .unwrap_or(0)
        };
        let named = |sites: &Sites| -> BTreeSet<(String, String)> {
            sites
                .iter()
                .flat_map(|(file, places)| places.keys().map(|f| (file.clone(), f.clone())))
                .collect()
        };
        let apart: Vec<String> = named(&found)
            .union(&named(&counted))
            .map(|(file, f)| (file, f, of(&found, file, f), of(&counted, file, f)))
            .filter(|(_, _, written, listed)| written != listed)
            .map(|(file, f, written, listed)| {
                format!("{file} {f}: writes {written}, listed {listed}")
            })
            .collect();
        assert!(
            apart.is_empty(),
            "something else writes into a room than server-rust/crates/momo-messaging/dm-unavailable-write-entries.json says: \
             put it there, with what it does in a DM that takes nothing new: {apart:#?}"
        );

        let entries = list["entries"].as_array().expect("entries");
        let ids: Vec<&str> = entries
            .iter()
            .map(|e| e["id"].as_str().expect("an id"))
            .collect();
        let known: BTreeSet<&str> = ids.iter().copied().collect();
        assert_eq!(known.len(), ids.len(), "an id is given once");
        let used: BTreeSet<&str> = listed
            .values()
            .flat_map(|f| f.values().flatten())
            .map(String::as_str)
            .collect();
        assert!(used.is_subset(&known), "{:?}", used.difference(&known));
        for entry in entries {
            let id = entry["id"].as_str().expect("an id");
            assert!(
                used.contains(id) != entry["through"].is_string(),
                "{id}: it is written somewhere, or goes through another"
            );
            for other in ["through", "with"] {
                assert!(
                    entry[other]
                        .as_str()
                        .is_none_or(|other| known.contains(other)),
                    "{id}: {other}"
                );
            }
        }
    }

    /// 시험 `"묶음#이름"`이 그 자리에 있는지예요.
    fn a_test_named(test: &str) -> bool {
        let (suite, name) = test.split_once('#').expect("suite#test");
        let (package, suite) = suite.split_once('/').expect("package/suite");
        ["bins", "crates"].iter().any(|part| {
            let path = sources()
                .join(part)
                .join(package)
                .join(format!("tests/{suite}.rs"));
            std::fs::read_to_string(path).is_ok_and(|text| text.contains(&format!("fn {name}(")))
        })
    }

    /// ADR-0241 D8 (#8175): 방에 글을 쓰는 길마다 금칙어를 어떻게 하는지 적혀 있어요. 새 길은 위의 시험 때문에 목록에 올라야
    /// 하고, 올라온 것은 여기서 정해요: 사람의 글이면 거절하는 줄이 있어야 하고, 에이전트의 글이면 글을 만드는 함수마다
    /// 가리는 줄이 글의 수만큼 있어야 해요.
    #[test]
    fn every_entry_says_what_the_word_filter_does_with_it() {
        let list: Value = serde_json::from_str(ENTRIES).expect("the list");
        let meanings = &list["wordFilter"];
        let mut what = BTreeMap::new();
        for entry in list["entries"].as_array().expect("entries") {
            let id = entry["id"].as_str().expect("an id");
            let filter = entry["wordFilter"].as_str().unwrap_or_default();
            assert!(
                meanings[filter].is_string(),
                "{id}: 금칙어를 어떻게 하는지 정해 주세요: {filter:?}"
            );
            let fits = match entry["who"].as_str().unwrap_or_default() {
                "person" => ["refused", "no_words", "not_a_message"].contains(&filter),
                "agent" => ["masked", "no_words", "not_a_message"].contains(&filter),
                "server" => filter == "server_line",
                _ => !["refused", "masked"].contains(&filter),
            };
            assert!(fits, "{id}: {filter}");
            let follows = entry["through"].is_string() || entry["with"].is_string();
            let places = entry["wordsAt"].as_array();
            if filter == "refused" {
                assert!(places.is_some() || follows, "{id}: 거절하는 곳이 없어요");
            }
            for place in places.into_iter().flatten() {
                let [file, function, says] =
                    ["file", "fn", "says"].map(|key| place[key].as_str().expect("wordsAt"));
                let text = std::fs::read_to_string(sources().join(file)).expect("a source");
                assert!(
                    body_of(&text, function).contains(says),
                    "{id}: {file} {function}에 {says} 줄이 없어요"
                );
            }
            if let Some(test) = entry["wordTest"].as_str() {
                assert!(a_test_named(test), "{id}: {test}");
            }
            what.insert(id, filter);
        }

        let masks = ["mask_agent_line_in_tx", "mask_line", "mask_card"].map(String::from);
        let lines = ["NewMessage {".to_string()];
        let sites: BTreeMap<String, BTreeMap<String, Vec<String>>> =
            serde_json::from_value(list["scan"]["sites"].clone()).expect("the places");
        let mut masked = 0;
        for (file, functions) in sites {
            let text = std::fs::read_to_string(sources().join(&file)).expect("a source");
            let (masks, lines) = (places(&text, &masks, &[]), places(&text, &[], &lines));
            let many = |of: &BTreeMap<String, usize>, f: &str| of.get(f).copied().unwrap_or(0);
            for (function, ids) in functions {
                if !ids.iter().any(|id| what[id.as_str()] == "masked") {
                    continue;
                }
                let (made, hidden) = (many(&lines, &function), many(&masks, &function));
                assert!(
                    hidden >= made,
                    "{file} {function}: 에이전트의 글 {made}개 가운데 {hidden}개만 금칙어를 가려요 \
                     (momo_messaging::mask_agent_line_in_tx)"
                );
                masked += hidden;
            }
        }
        assert!(masked >= 15, "가리는 곳을 못 찾았어요: {masked}");
    }

    /// Who writes and what becomes of it are words of a closed set, and something holds every entry to them.
    #[test]
    fn every_entry_of_the_list_is_held_by_a_test() {
        let list: Value = serde_json::from_str(ENTRIES).expect("the list");
        assert_eq!(list["refusal"]["code"], DM_UNAVAILABLE_CODE);
        for entry in list["entries"].as_array().expect("entries") {
            let id = entry["id"].as_str().expect("an id");
            let who = entry["who"].as_str().unwrap_or_default();
            assert!(
                ["person", "agent", "server", "any"].contains(&who),
                "{id}: {who}"
            );
            let what = entry["inAShutRoom"].as_str().unwrap_or_default();
            assert!(list["words"][what].is_string(), "{id}: {what}");
            if let Some(test) = entry["test"].as_str() {
                let (suite, name) = test.split_once('#').expect("suite#test");
                let (package, suite) = suite.split_once('/').expect("package/suite");
                let paths = ["bins", "crates"].map(|part| {
                    sources()
                        .join(part)
                        .join(package)
                        .join(format!("tests/{suite}.rs"))
                });
                let text = paths
                    .iter()
                    .find_map(|path| std::fs::read_to_string(path).ok());
                let text = text.unwrap_or_else(|| panic!("{id}: no suite {package}/{suite}"));
                assert!(
                    text.contains(&format!("fn {name}(")),
                    "{id}: no test {name} in {suite}"
                );
            } else {
                // A way of channels that no test takes to a DM: the words that keep it out are still where they were.
                let guard = &entry["guard"];
                let [file, function, says] = ["file", "fn", "says"]
                    .map(|key| guard[key].as_str().unwrap_or_else(|| panic!("{id}: {key}")));
                assert_eq!(what, "not_here", "{id}: a test holds it");
                let text = std::fs::read_to_string(sources().join(file)).expect("a source");
                let text = if function == "?" {
                    text.as_str()
                } else {
                    body_of(&text, function)
                };
                assert!(
                    text.contains(says),
                    "{id}: {file} {function} does not say {says}"
                );
            }
        }
    }
}
