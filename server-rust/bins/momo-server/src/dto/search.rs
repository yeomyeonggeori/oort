//! Request and response types for workspace message search.

use chrono::{DateTime, Utc};
use momo_messaging::{SearchFilters, SearchScope};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::MessageRefStubDto;

/// `GET …/search/messages` query string. Parsed leniently like
/// [`HistoryQuery`](super::HistoryQuery): a garbage `limit` falls back to the default rather than
/// 400-ing, matching Swift's `Int($0) ?? 20`. `q`, `cursor`, `channel`, `author`, `from` and `to`
/// *are* validated, because an unusable value there changes which rows come back.
#[derive(Debug, Default, Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// Optional channel scope (#1931 / BT-3). Absent — or present and blank —
    /// is the workspace scope this route has always had.
    #[serde(default)]
    pub channel: Option<String>,
    /// Optional author and `[from, to)` epoch-ms bounds (#7700).
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
}

impl SearchQuery {
    pub fn limit(&self) -> Option<i64> {
        self.limit.as_deref().and_then(|raw| raw.parse().ok())
    }

    /// The requested scope, or `Err` when `channel` is present but not a UUID.
    ///
    /// **`?channel=` with no value is the workspace scope, not a 400.** That is
    /// what a client sends the moment it clears the chip by emptying the field
    /// instead of dropping the key, and there is no channel in it to narrow to,
    /// so widening is the only coherent reading. Nothing rides on the leniency:
    /// a cursor minted under a channel scope is still refused at the workspace
    /// scope (`SearchScope::accept_cursor`), so a client that blanks the
    /// parameter mid-page gets a 400 rather than a silently wider page.
    ///
    /// A *malformed* value is a 400, not a 404: it names no channel that could
    /// exist or not exist, so it is a bad request in the same sense
    /// `workspace_scope`'s unparseable `{ws}` is — the 404 is reserved for the
    /// well-formed id the caller may not read.
    pub fn scope(&self) -> Result<SearchScope, SearchRequestInvalidChannel> {
        match self.channel.as_deref().map(str::trim) {
            None | Some("") => Ok(SearchScope::Workspace),
            Some(raw) => Uuid::parse_str(raw)
                .map(SearchScope::Channel)
                .map_err(|_| SearchRequestInvalidChannel),
        }
    }

    /// Parse `author`, `from` and `to` filters (#7700) before touching Postgres.
    pub fn filters(&self) -> Result<SearchFilters, SearchRequestInvalidFilter> {
        let author_member_id = match self.author.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(r) => {
                Some(Uuid::parse_str(r).map_err(|_| SearchRequestInvalidFilter::InvalidAuthor)?)
            }
        };
        let from_ms =
            parse_ms(self.from.as_deref()).map_err(|_| SearchRequestInvalidFilter::InvalidFrom)?;
        let to_ms =
            parse_ms(self.to.as_deref()).map_err(|_| SearchRequestInvalidFilter::InvalidTo)?;
        if let (Some(f), Some(t)) = (from_ms, to_ms) {
            if f >= t {
                return Err(SearchRequestInvalidFilter::EmptyRange);
            }
        }
        Ok(SearchFilters {
            author_member_id,
            from_ms,
            to_ms,
        })
    }
}

fn parse_ms(raw: Option<&str>) -> Result<Option<i64>, ()> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(s) if s.bytes().all(|b| b.is_ascii_digit()) => {
            let ms = s.parse::<i64>().map_err(|_| ())?;
            DateTime::<Utc>::from_timestamp_millis(ms).ok_or(())?;
            Ok(Some(ms))
        }
        Some(_) => Err(()),
    }
}

/// Invalid `author`, `from` or `to` query parameter (#7700).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SearchRequestInvalidFilter {
    #[error("invalid author id")]
    InvalidAuthor,
    #[error("invalid from timestamp")]
    InvalidFrom,
    #[error("invalid to timestamp")]
    InvalidTo,
    #[error("from must be earlier than to")]
    EmptyRange,
}

/// `channel=` was present and is not a UUID (#1931). A unit type rather than a
/// message: the route owns the 400 wording, like every other parse guard here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchRequestInvalidChannel;

/// Swift `WorkspaceMessageSearchHitDTO` (:268-276). `createdAtMs` is
/// milliseconds on the wire even though the cursor keeps microseconds.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMessageSearchHitDto {
    pub channel_id: String,
    pub message_id: String,
    pub seq: i64,
    pub author_member_id: String,
    pub created_at_ms: i64,
    pub snippet: String,
    /// Zero-based offset of the match inside `snippet`.
    pub match_offset: i32,
    /// 이 글에 붙은 표시예요(ADR-0241 D5 · ADR-0226 D5). 앱이 표시를 풀어 부탁한 사람을 알고 가릴지를 정해요. 없으면 칸이 없어요.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
}

/// Swift `WorkspaceMessageSearchResponse` (:278-281).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMessageSearchResponse {
    pub hits: Vec<WorkspaceMessageSearchHitDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_count: Option<i64>,
}
