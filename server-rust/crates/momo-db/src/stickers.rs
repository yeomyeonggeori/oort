//! ADR-0218 §23.4 (#8090): which sticker set pictures nobody may see, decided when something is read.
//!
//! The list is the server's own: the `blocked` of the set catalogue in this build, and what the operator writes in
//! [`StickerBlocks::SETTING`] without waiting for a build. No row of a workspace is rewritten by a block. It lives in this
//! crate because the picture list and the reaction door, which are in two crates, ask the same question.

use std::collections::BTreeSet;
use std::sync::Arc;

use sqlx::PgConnection;
use uuid::Uuid;

/// The blocked pictures, each `<set>/<number>`. Every edition of that number is blocked.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StickerBlocks(Arc<Vec<String>>);

/// `<set>/<number>` in its one spelling.
pub fn sticker_key(set: &str, number: i32) -> String {
    format!("{set}/{number}")
}

fn canonical(key: &str) -> bool {
    key.split_once('/').is_some_and(|(set, number)| {
        (2..=30).contains(&set.len())
            && set
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && number
                .parse::<i32>()
                .is_ok_and(|parsed| parsed > 0 && parsed.to_string() == number)
    })
}

impl StickerBlocks {
    /// Comma or whitespace separated `<set>/<number>`.
    pub const SETTING: &'static str = "MOMO_STICKERS_BLOCKED";

    /// The entries that can be read, and how many cannot. A mistyped entry never takes the others with it.
    pub fn parse(raw: &str) -> (StickerBlocks, usize) {
        let (good, bad): (Vec<&str>, Vec<&str>) = raw
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|entry| !entry.is_empty())
            .partition(|entry| canonical(entry));
        (StickerBlocks::of(good), bad.len())
    }

    /// The operator's list, as the process was started with it. An entry that cannot be read is said loudly and the
    /// others hold.
    pub fn from_env() -> StickerBlocks {
        let raw = std::env::var_os(StickerBlocks::SETTING).unwrap_or_default();
        let (blocks, unreadable) = StickerBlocks::parse(&raw.to_string_lossy());
        if unreadable > 0 {
            tracing::error!(
                variable = StickerBlocks::SETTING,
                unreadable,
                "some entries are not <set>/<number> and block nothing"
            );
        }
        blocks
    }

    /// The canonical entries of `keys`, sorted, each once.
    pub fn of<S: AsRef<str>>(keys: impl IntoIterator<Item = S>) -> StickerBlocks {
        let keys: BTreeSet<String> = keys
            .into_iter()
            .map(|key| key.as_ref().to_owned())
            .filter(|key| canonical(key))
            .collect();
        StickerBlocks(Arc::new(keys.into_iter().collect()))
    }

    pub fn with(&self, other: &StickerBlocks) -> StickerBlocks {
        StickerBlocks::of(self.0.iter().chain(other.0.iter()))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn keys(&self) -> &[String] {
        &self.0
    }

    pub fn contains(&self, set: &str, number: i32) -> bool {
        self.0.binary_search(&sticker_key(set, number)).is_ok()
    }

    /// What `expression_catalog.stickers_blocked_rev` holds after this list was applied. It is the list itself: the
    /// next change has to know which pictures came back, and a digest could not say.
    pub fn rev(&self) -> String {
        self.0.join(",")
    }
}

/// SQL: the expression aliased `e` came from a set and its number is in the text array `$n`.
pub fn blocked_expression_sql(n: usize) -> String {
    format!(
        "EXISTS (SELECT 1 FROM expression_pack_item bi WHERE bi.workspace_id = e.workspace_id \
          AND bi.expression_id = e.id AND bi.pack_id || '/' || bi.item_no = ANY(${n}))"
    )
}

/// Is this expression blocked now? With nothing blocked the set tables are not read.
pub async fn expression_blocked_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    expression: Uuid,
    blocks: &StickerBlocks,
) -> Result<bool, sqlx::Error> {
    if blocks.is_empty() {
        return Ok(false);
    }
    sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 FROM expression e WHERE e.workspace_id = $1 AND e.id = $2 AND {})",
        blocked_expression_sql(3)
    ))
    .bind(workspace)
    .bind(expression)
    .bind(blocks.keys())
    .fetch_one(conn)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mistyped_entry_is_counted_and_the_others_still_block() {
        let (blocks, bad) =
            StickerBlocks::parse(" cats/3,cats/12\ncats/3, Cats/1 cats/0 cats/03 7 cats/x ");
        assert_eq!(blocks.keys(), ["cats/12", "cats/3"]);
        assert_eq!(bad, 5);
        assert!(blocks.contains("cats", 3) && !blocks.contains("cats", 1));
        assert_eq!(StickerBlocks::parse(&blocks.rev()), (blocks, 0));
    }

    #[test]
    fn two_lists_are_one_sorted_list() {
        let both = StickerBlocks::of(["b-b/1", "aa/2"]).with(&StickerBlocks::of(["aa/2", "aa/10"]));
        assert_eq!(both.rev(), "aa/10,aa/2,b-b/1");
        assert_eq!(StickerBlocks::default().rev(), "");
    }
}
