//! ADR-0229 D1-8 · R22 (#6666) — an archived channel takes nothing new.
//!
//! Archiving a public or private channel (R19) keeps its seats, history and approvals, and
//! closes every path that would put something new into it: a message or thread reply (the
//! message spine), an edit or streamed slice, a reaction added or taken off, a scheduled send,
//! and an agent's answer. The list of entries and where each one is closed lives in
//! `server-rust/crates/momo-messaging/archived-channel-write-entries.json`; a source scan reads that file and fails when a
//! write site appears that the list does not name.
//!
//! **Scope: `public` and `private` only.** `kind = 'dm'` rows also carry `archived_at`, with
//! their own close/reopen meaning (`dm.rs`, `dm_closure.rs`), so a DM answers here as "open"
//! and every DM path keeps exactly the behaviour it had.
//!
//! **One closed reason.** Every refusal is the same code, [`CHANNEL_ARCHIVED_CODE`], and the same
//! sentence. Callers judge membership and visibility *first*, so a non-member of a private
//! channel keeps the answer it got before the channel was archived and learns nothing.

use momo_db::{DbError, PgConnection};
use uuid::Uuid;

/// `error.code` of every write refused because the channel is archived (ADR-0229 R22).
pub const CHANNEL_ARCHIVED_CODE: &str = "channel_archived";

/// The sentence that rides [`CHANNEL_ARCHIVED_CODE`].
pub const CHANNEL_ARCHIVED_MESSAGE: &str = "this channel is archived and takes no new writes";

/// The channel's row as a write asks for it: is it an archived **public or private** channel, and is it a DM, whose own
/// door is [`crate::dm_door`]. One read answers both, so a message to a channel asks nothing more for the second.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ChannelDoor {
    pub(crate) archived: bool,
    pub(crate) dm: bool,
}

/// The one judgment both reads share. Selected by id alone and projected (never filtered on), so a locked read returns the
/// row as it stands after any wait.
const CHANNEL_DOOR_SQL: &str =
    "SELECT kind IN ('public', 'private') AND archived_at IS NOT NULL, kind = 'dm' \
       FROM channel WHERE id = $1";

async fn channel_door(
    conn: &mut PgConnection,
    channel_id: Uuid,
    sql: &str,
) -> Result<ChannelDoor, DbError> {
    let door: Option<(bool, bool)> = sqlx::query_as(sql)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(
        door.map_or_else(ChannelDoor::default, |(archived, dm)| ChannelDoor {
            archived,
            dm,
        }),
    )
}

/// Is `channel_id` an archived public or private channel? Unlocked read.
///
/// `false` for an unknown id, a DM, or a live channel. The message spine calls this before its
/// insert (so a refused send writes nothing) and again after it — see
/// [`crate::message`]'s `insert_message_in_tx` for why the second read is the one that closes the
/// race with a concurrent archive.
pub async fn channel_archived_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    Ok(channel_door_in_tx(conn, channel_id).await?.archived)
}

/// [`channel_archived_in_tx`] and whether the channel is a DM. An unknown id is neither.
pub(crate) async fn channel_door_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<ChannelDoor, DbError> {
    channel_door(conn, channel_id, CHANNEL_DOOR_SQL).await
}

/// [`channel_archived_in_tx`] under `FOR KEY SHARE` on the channel row.
///
/// For the write paths whose rows have no foreign key to `channel` (reactions, edits): archive
/// holds `FOR UPDATE` on the channel (`lock_channel_archive_target_in_tx`), which conflicts with
/// `KEY SHARE`, so a reaction racing an archive waits for it and then reads the committed
/// `archived_at` (the row is re-read after the wait). `KEY SHARE` does not conflict with the
/// `NO KEY UPDATE` a rename or the last-member auto-archive takes, so this adds no wait there
/// (`membership_lifecycle.rs` lock-order note). The row is selected by id alone and the flag is
/// projected, never filtered on, so a row archived during the wait is still the row returned.
pub async fn channel_archived_key_share_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    Ok(channel_door_key_share_in_tx(conn, channel_id)
        .await?
        .archived)
}

/// [`channel_archived_key_share_in_tx`] and whether the channel is a DM.
pub(crate) async fn channel_door_key_share_in_tx(
    conn: &mut PgConnection,
    channel_id: Uuid,
) -> Result<ChannelDoor, DbError> {
    channel_door(
        conn,
        channel_id,
        &format!("{CHANNEL_DOOR_SQL} FOR KEY SHARE"),
    )
    .await
}

/// Workspace-scoped archive check under `FOR SHARE` on the channel row.
///
/// Conflicts with both explicit channel archive (`FOR UPDATE OF c` in
/// [`crate::lock_channel_archive_target_in_tx`]) and non-key channel updates
/// that set `archived_at` (`FOR NO KEY UPDATE OF c` in private-channel
/// last-member auto-archive or direct updates), while staying compatible with
/// `FOR KEY SHARE` (message/membership FKs, reactions) and other `FOR SHARE`
/// readers. Selected by `(workspace_id, id)` alone and projected (never
/// filtered on `archived_at`), so a waiting transaction evaluates the committed
/// post-wait archive state before any approval write.
const ARCHIVED_WORKSPACE_SHARE_SQL: &str =
    "SELECT kind IN ('public', 'private') AND archived_at IS NOT NULL \
       FROM channel \
      WHERE workspace_id = $1 AND id = $2 \
      FOR SHARE";

/// Is `(workspace_id, channel_id)` an archived public or private channel?
/// Takes `FOR SHARE` on the channel row and returns the post-wait committed
/// state (`false` for an unknown id, a DM, or a live channel).
pub async fn channel_archived_share_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    let archived: Option<bool> = sqlx::query_scalar(ARCHIVED_WORKSPACE_SHARE_SQL)
        .bind(workspace_id)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(archived.unwrap_or(false))
}

/// The entry list, as committed (`server-rust/crates/momo-messaging/archived-channel-write-entries.json`). Read by the source
/// scan and the PG suite so the two cannot name different entries.
pub const ARCHIVED_CHANNEL_WRITE_ENTRIES_JSON: &str =
    include_str!("../archived-channel-write-entries.json");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_refusal_is_one_closed_code() {
        assert_eq!(CHANNEL_ARCHIVED_CODE, "channel_archived");
        assert!(!CHANNEL_ARCHIVED_MESSAGE.is_empty());
    }

    #[test]
    fn workspace_share_archive_guard_locks_for_share_and_projects_archived_flag() {
        let (select_part, where_part) = ARCHIVED_WORKSPACE_SHARE_SQL
            .split_once("WHERE ")
            .expect("ARCHIVED_WORKSPACE_SHARE_SQL must have a WHERE clause");
        assert!(
            select_part.contains("kind IN ('public', 'private') AND archived_at IS NOT NULL"),
            "must project archived status on public/private channels: {select_part}"
        );
        assert!(
            where_part.contains("workspace_id = $1 AND id = $2"),
            "must scope channel lock to workspace_id + id: {where_part}"
        );
        assert!(
            where_part.trim_end().ends_with("FOR SHARE"),
            "must acquire FOR SHARE to conflict with both FOR UPDATE and FOR NO KEY UPDATE archive writers: {where_part}"
        );
        assert!(
            !where_part.contains("archived_at"),
            "must not filter on archived_at in WHERE so post-wait EPQ always returns the committed row: {where_part}"
        );
    }

    #[test]
    fn the_entry_list_parses_and_names_each_entry_once() {
        let parsed: serde_json::Value =
            serde_json::from_str(ARCHIVED_CHANNEL_WRITE_ENTRIES_JSON).expect("entry list is JSON");
        let entries = parsed["entries"].as_array().expect("entries array");
        assert!(!entries.is_empty());
        let mut ids: Vec<&str> = entries
            .iter()
            .map(|entry| entry["id"].as_str().expect("entry id"))
            .collect();
        let total = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), total, "entry ids are unique");
    }

    /// ADR-0229 R22 (#6666) — the sweep. Every message insert, reaction write, body rewrite and
    /// spine call in server-rust sources is counted per file and compared with the committed
    /// list. A write site the list does not name (a second `INSERT INTO message`, a reaction
    /// written outside the guarded functions, a new producer) turns this red until it is listed —
    /// and, for the SQL kinds, closed.
    #[test]
    fn every_write_site_in_the_sources_is_in_the_entry_list() {
        use std::collections::BTreeMap;
        use std::path::{Path, PathBuf};

        fn rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
            let Ok(read) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in read.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    rs_files(&path, out);
                } else if path.extension().is_some_and(|ext| ext == "rs") {
                    out.push(path);
                }
            }
        }

        fn is_ident(byte: u8) -> bool {
            byte.is_ascii_alphanumeric() || byte == b'_'
        }

        fn count(line: &str, needle: &str, call_style: bool) -> u64 {
            let bytes = line.as_bytes();
            let mut found = 0;
            let mut from = 0;
            while let Some(offset) = line[from..].find(needle) {
                let at = from + offset;
                let ok = !call_style
                    || ((at == 0 || !is_ident(bytes[at - 1]))
                        && !(at >= 3 && &line[at - 3..at] == "fn "));
                if ok {
                    found += 1;
                }
                from = at + needle.len();
            }
            found
        }

        let parsed: serde_json::Value =
            serde_json::from_str(ARCHIVED_CHANNEL_WRITE_ENTRIES_JSON).expect("entry list is JSON");
        let scan = &parsed["scan"];
        let spine: Vec<String> = scan["spineFunctions"]
            .as_array()
            .expect("spineFunctions")
            .iter()
            .map(|name| format!("{}(", name.as_str().expect("name")))
            .collect();
        let needles: BTreeMap<String, Vec<String>> = scan["needles"]
            .as_object()
            .expect("needles")
            .iter()
            .map(|(kind, list)| {
                let list = list
                    .as_array()
                    .expect("needle list")
                    .iter()
                    .map(|needle| needle.as_str().expect("needle").to_string())
                    .collect();
                (kind.clone(), list)
            })
            .collect();

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut files = Vec::new();
        for top in ["bins", "crates"] {
            rs_files(&root.join(top), &mut files);
        }
        let mut found: BTreeMap<String, BTreeMap<String, u64>> = BTreeMap::new();
        found.insert("spine_call".into(), BTreeMap::new());
        for kind in needles.keys() {
            found.insert(kind.clone(), BTreeMap::new());
        }
        for path in files {
            let relative = path
                .strip_prefix(&root)
                .expect("under server-rust")
                .to_string_lossy()
                .replace('\\', "/");
            // Sources only: integration tests and build output are not entries.
            if !relative.contains("/src/") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("read source");
            for line in text.lines() {
                if line.trim_start().starts_with("//") {
                    continue;
                }
                let calls: u64 = spine.iter().map(|needle| count(line, needle, true)).sum();
                if calls > 0 {
                    *found
                        .get_mut("spine_call")
                        .expect("kind")
                        .entry(relative.clone())
                        .or_default() += calls;
                }
                for (kind, list) in &needles {
                    let hits: u64 = list.iter().map(|needle| count(line, needle, false)).sum();
                    if hits > 0 {
                        *found
                            .get_mut(kind)
                            .expect("kind")
                            .entry(relative.clone())
                            .or_default() += hits;
                    }
                }
            }
        }

        let listed: BTreeMap<String, BTreeMap<String, u64>> =
            serde_json::from_value(scan["sites"].clone()).expect("sites");
        assert_eq!(
            found, listed,
            "a write site changed: list it in server-rust/crates/momo-messaging/archived-channel-write-entries.json \
             (and close it for an archived channel) before it ships"
        );
        // The one INSERT INTO message is the spine that refuses archived channels.
        assert_eq!(
            listed["message_insert"].keys().collect::<Vec<_>>(),
            vec!["crates/momo-messaging/src/message.rs"]
        );
    }
}
