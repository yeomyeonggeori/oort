//! Pure outbound payload transformation for `oort`, `slack`, and `discord`
//! formats (ADR-0233 D9 / #6714).
//!
//! ## Architectural boundary
//!
//! * **Lives strictly inside `momo-webhook-sender`**: `momo-server` (api) never
//!   formats or sends outbound webhook payloads.
//! * **Pure function**: no DB, no network, no clock, no randomness. Given a
//!   [`SubscriptionFormat`] and the outbox event JSON, produces deterministic
//!   bytes.
//! * **Official service limits** (verified 2026-12-10 against official docs):
//!   * Slack Incoming Webhook (`docs.slack.dev/messaging/sending-messages-using-incoming-webhooks`,
//!     `…/reference/block-kit/blocks`, `…/messaging/formatting-message-text`,
//!     `…/reference/methods/chat.postMessage`):
//!     `text` required (`no_text` if absent; 4,000 chars recommended / 40,000 hard),
//!     `blocks` ≤ 50, `header.text` ≤ 150, `section.text` ≤ 3,000,
//!     `section.fields` ≤ 10 × 2,000. `&`, `<`, `>` escaped as HTML entities so
//!     `<!channel>`, `<!here>`, `<!everyone>`, `<@U…>` never ping.
//!   * Discord Execute Webhook (`docs.discord.com/developers/resources/webhook`,
//!     `…/resources/message`):
//!     at least one of `content` (≤ 2,000) / `embeds` (≤ 10), embed `title` ≤ 256,
//!     `description` ≤ 4,096, `fields` ≤ 25 (`name` ≤ 256, `value` ≤ 1,024),
//!     `footer.text` ≤ 2,048, `author.name` ≤ 256, combined sum across all embeds
//!     ≤ 6,000 chars (exceeding returns 400). `"allowed_mentions": {"parse": []}`
//!     suppresses all user/role/everyone mentions.

use momo_webhook::SubscriptionFormat;
use serde::Serialize;
use serde_json::{Map, Value};

// ---------------------------------------------------------------------------
// Slack Incoming Webhook official limits (docs.slack.dev, verified 2026-12-10)
// ---------------------------------------------------------------------------

/// Recommended `text` field ceiling (`chat.postMessage` splits > 4,000 chars and
/// truncates > 40,000 chars). Staying within 4,000 keeps notifications intact.
pub const SLACK_TEXT_MAX_CHARS: usize = 4_000;
/// Maximum number of Block Kit blocks per message.
pub const SLACK_MAX_BLOCKS: usize = 50;
/// Maximum `header` block `plain_text` length.
pub const SLACK_HEADER_TEXT_MAX_CHARS: usize = 150;
/// Maximum `section` block `text` length.
pub const SLACK_SECTION_TEXT_MAX_CHARS: usize = 3_000;
/// Maximum number of `fields` inside one `section` block.
pub const SLACK_SECTION_MAX_FIELDS: usize = 10;
/// Maximum character length of each `section.fields[i].text`.
pub const SLACK_SECTION_FIELD_MAX_CHARS: usize = 2_000;

// ---------------------------------------------------------------------------
// Discord Execute Webhook official limits (docs.discord.com, verified 2026-12-10)
// ---------------------------------------------------------------------------

/// Maximum `content` length if used.
pub const DISCORD_CONTENT_MAX_CHARS: usize = 2_000;
/// Maximum number of `embeds` per message.
pub const DISCORD_MAX_EMBEDS: usize = 10;
/// Maximum `embed.title` length.
pub const DISCORD_EMBED_TITLE_MAX_CHARS: usize = 256;
/// Maximum `embed.description` length.
pub const DISCORD_EMBED_DESCRIPTION_MAX_CHARS: usize = 4_096;
/// Maximum number of `embed.fields`.
pub const DISCORD_EMBED_MAX_FIELDS: usize = 25;
/// Maximum `embed.fields[i].name` length.
pub const DISCORD_EMBED_FIELD_NAME_MAX_CHARS: usize = 256;
/// Maximum `embed.fields[i].value` length.
pub const DISCORD_EMBED_FIELD_VALUE_MAX_CHARS: usize = 1_024;
/// Maximum `embed.footer.text` length.
pub const DISCORD_EMBED_FOOTER_TEXT_MAX_CHARS: usize = 2_048;
/// Maximum `embed.author.name` length.
pub const DISCORD_EMBED_AUTHOR_NAME_MAX_CHARS: usize = 256;
/// Maximum combined sum of `title`, `description`, all `field.name`,
/// `field.value`, `footer.text`, and `author.name` across all embeds (400 if exceeded).
pub const DISCORD_EMBEDS_TOTAL_MAX_CHARS: usize = 6_000;

/// Output of [`format_delivery_body`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedDelivery {
    pub body: Vec<u8>,
    pub content_type: &'static str,
}

#[derive(Debug, thiserror::Error)]
pub enum FormatError {
    #[error("failed to serialize webhook payload: {0}")]
    Encode(#[from] serde_json::Error),
}

/// Pure conversion from an outbox event JSON value to the wire body for
/// `format`.
///
/// * `Oort`: serializes `event` verbatim (zero change to v0 bytes/signatures).
/// * `Slack`: Slack Incoming Webhook JSON (`text` + `blocks`), length-clamped
///   and `&`/`<`/`>`-escaped.
/// * `Discord`: Discord Execute Webhook JSON (`embeds` +
///   `"allowed_mentions": {"parse": []}`), length-clamped to both per-field
///   limits and the 6,000-character combined embed budget.
pub fn format_delivery_body(
    format: SubscriptionFormat,
    event: &Value,
) -> Result<FormattedDelivery, FormatError> {
    match format {
        SubscriptionFormat::Oort => Ok(FormattedDelivery {
            body: serde_json::to_vec(event)?,
            content_type: "application/json",
        }),
        SubscriptionFormat::Slack => {
            let payload = build_slack_payload(event);
            Ok(FormattedDelivery {
                body: serde_json::to_vec(&payload)?,
                content_type: "application/json; charset=utf-8",
            })
        }
        SubscriptionFormat::Discord => {
            let payload = build_discord_payload(event);
            Ok(FormattedDelivery {
                body: serde_json::to_vec(&payload)?,
                content_type: "application/json",
            })
        }
    }
}

// ---------------------------------------------------------------------------
// Shared event projection (server-owned fixed templates per event kind)
// ---------------------------------------------------------------------------

struct EventProjection {
    kind: String,
    event_id: Option<String>,
    occurred_at: Option<String>,
    /// Fixed server-owned headline (never contains untrusted user input).
    headline: &'static str,
    /// Main body or structured status summary. Present only when allowed by the
    /// event kind and supplied by the event envelope (respects subscription
    /// kind & body-inclusion policy without reading DB).
    summary: Option<String>,
    /// Bounded `(label, raw_value)` metadata pairs rendered in fields.
    metadata: Vec<(&'static str, String)>,
}

fn project_event(event: &Value) -> EventProjection {
    let kind = event
        .get("kind")
        .or_else(|| event.get("type"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string();
    let event_id = event
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let occurred_at = event
        .get("occurred_at")
        .and_then(Value::as_str)
        .filter(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        .map(ToOwned::to_owned);
    let data = event.get("data").and_then(Value::as_object);

    let mut metadata: Vec<(&'static str, String)> = Vec::new();
    metadata.push(("종류", kind.clone()));

    let (headline, summary) = match kind.as_str() {
        // Body-carrying arms are a closed list that mirrors the subscribable
        // kinds (`EVENT_KINDS` / migration 033 CHECK). Any other spelling —
        // aliases, case variants, future kinds — falls through to the `_` arm,
        // which carries ids only.
        "mention" => {
            push_opt_str(&mut metadata, "채널", data, "channel_id");
            push_opt_i64(&mut metadata, "순번", data, "seq");
            push_opt_str(&mut metadata, "글", data, "message_id");
            push_opt_str(&mut metadata, "작성자", data, "author_member_id");
            let body = non_empty_str(data, "body");
            ("oort · 새 멘션", body)
        }
        "approval_request" => {
            push_opt_str(&mut metadata, "채널", data, "channel_id");
            push_opt_i64(&mut metadata, "순번", data, "seq");
            push_opt_str(&mut metadata, "글", data, "message_id");
            push_opt_str(&mut metadata, "실행", data, "run_id");
            // Never dump raw `data.props`; only carry `data.body` when present.
            let body = non_empty_str(data, "body");
            ("oort · 승인 요청", body)
        }
        "work.status_changed" | "work.session.status_changed" => {
            let prev = non_empty_str(data, "previous_status").unwrap_or_else(|| "-".to_string());
            let next = non_empty_str(data, "status").unwrap_or_else(|| "-".to_string());
            let tool = non_empty_str(data, "tool");
            let end_reason = non_empty_str(data, "end_reason");
            push_opt_str(&mut metadata, "세션", data, "work_session_id");
            push_opt_str(&mut metadata, "채널", data, "channel_id");
            if let Some(ref tool) = tool {
                metadata.push(("도구", tool.clone()));
            }
            push_opt_i64(&mut metadata, "종료 코드", data, "exit_code");
            if let Some(ref reason) = end_reason {
                metadata.push(("사유", reason.clone()));
            }
            // Work status events never carry message bodies.
            let status_line = match tool {
                Some(tool) => format!("{tool}: {prev} → {next}"),
                None => format!("상태 변경: {prev} → {next}"),
            };
            ("oort · 작업 상태 변경", Some(status_line))
        }
        kind if kind.starts_with("system.")
            && matches!(event["status"].as_str(), Some("firing" | "recovered")) =>
        {
            let st = event["status"].as_str().unwrap_or("firing");
            metadata.push(("상태", st.into()));
            ("oort · 시스템 경보", Some(format!("{kind} ({st})")))
        }
        _ => {
            push_opt_str(&mut metadata, "채널", data, "channel_id");
            push_opt_str(&mut metadata, "글", data, "message_id");
            // ADR-0233 D3: a kind outside the closed list above carries ids
            // only — never `data.body` (this also covers `signal.*`). Widening
            // what reaches a human-read channel must be a new explicit arm.
            ("oort · 이벤트 알림", None)
        }
    };

    EventProjection {
        kind,
        event_id,
        occurred_at,
        headline,
        summary,
        metadata,
    }
}

fn non_empty_str(data: Option<&Map<String, Value>>, key: &str) -> Option<String> {
    data.and_then(|map| map.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn push_opt_str(
    out: &mut Vec<(&'static str, String)>,
    label: &'static str,
    data: Option<&Map<String, Value>>,
    key: &str,
) {
    if let Some(value) = non_empty_str(data, key) {
        out.push((label, value));
    }
}

fn push_opt_i64(
    out: &mut Vec<(&'static str, String)>,
    label: &'static str,
    data: Option<&Map<String, Value>>,
    key: &str,
) {
    if let Some(value) = data.and_then(|map| map.get(key)).and_then(Value::as_i64) {
        out.push((label, value.to_string()));
    }
}

// ---------------------------------------------------------------------------
// Escaping & character-bounded truncation (UTF-8 safe, entity-safe)
// ---------------------------------------------------------------------------

/// Escape `&`, `<`, `>` for Slack `mrkdwn` and top-level `text`
/// (`docs.slack.dev/messaging/formatting-message-text`), preventing
/// `<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^…>`, `<@U…>`, and
/// `<url|label>` control sequences from firing or spoofing links.
pub fn escape_slack_mrkdwn(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}

/// Escape `&`/`<`/`>` for Slack while guaranteeing the escaped result has at
/// most `max_chars` Unicode scalar values and never cuts inside an HTML entity.
pub fn escape_and_truncate_slack(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let full = escape_slack_mrkdwn(input);
    if full.chars().count() <= max_chars {
        return full;
    }
    if max_chars == 1 {
        return "…".to_string();
    }
    let budget = max_chars - 1; // Reserve 1 char for '…'.
    let mut out = String::with_capacity(max_chars);
    let mut used = 0usize;
    for ch in input.chars() {
        let piece = match ch {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            _ => {
                if used + 1 > budget {
                    break;
                }
                out.push(ch);
                used += 1;
                continue;
            }
        };
        let piece_len = piece.len(); // ASCII entities: len == chars().count()
        if used + piece_len > budget {
            break;
        }
        out.push_str(piece);
        used += piece_len;
    }
    out.push('…');
    out
}

/// Truncate a plain string to at most `max_chars` Unicode scalar values,
/// appending `'…'` when shortened.
pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    if max_chars == 1 {
        return "…".to_string();
    }
    let mut out: String = input.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// Slack Incoming Webhook payload builder
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct SlackPayload {
    text: String,
    blocks: Vec<SlackBlock>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SlackBlock {
    Header {
        text: SlackPlainText,
    },
    Section {
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<SlackMrkdwnText>,
        #[serde(skip_serializing_if = "Option::is_none")]
        fields: Option<Vec<SlackMrkdwnText>>,
    },
}

#[derive(Debug, Serialize)]
struct SlackPlainText {
    #[serde(rename = "type")]
    kind: &'static str,
    text: String,
    emoji: bool,
}

#[derive(Debug, Serialize)]
struct SlackMrkdwnText {
    #[serde(rename = "type")]
    kind: &'static str,
    text: String,
}

fn build_slack_payload(event: &Value) -> SlackPayload {
    let proj = project_event(event);
    let headline = truncate_chars(proj.headline, SLACK_HEADER_TEXT_MAX_CHARS);

    // Top-level `text` is mandatory (`no_text` if absent) and parsed as mrkdwn
    // by Slack, so every dynamic piece must be entity-escaped and bounded.
    let fallback_raw = match &proj.summary {
        Some(summary) => format!("{}\n{}", proj.headline, summary),
        None => format!("{} ({})", proj.headline, proj.kind),
    };
    let text = escape_and_truncate_slack(&fallback_raw, SLACK_TEXT_MAX_CHARS);

    let mut blocks: Vec<SlackBlock> = Vec::with_capacity(3);
    blocks.push(SlackBlock::Header {
        text: SlackPlainText {
            kind: "plain_text",
            text: headline,
            emoji: false,
        },
    });

    if let Some(summary) = &proj.summary {
        let escaped_body = escape_and_truncate_slack(summary, SLACK_SECTION_TEXT_MAX_CHARS);
        blocks.push(SlackBlock::Section {
            text: Some(SlackMrkdwnText {
                kind: "mrkdwn",
                text: escaped_body,
            }),
            fields: None,
        });
    }

    let mut fields: Vec<SlackMrkdwnText> = proj
        .metadata
        .iter()
        .take(SLACK_SECTION_MAX_FIELDS)
        .map(|(label, raw_value)| {
            // Prefix `*label*\n` is server-owned plain text; value is escaped.
            let prefix = format!("*{label}*\n");
            let prefix_chars = prefix.chars().count();
            let value_budget = SLACK_SECTION_FIELD_MAX_CHARS.saturating_sub(prefix_chars);
            let escaped_value = escape_and_truncate_slack(raw_value, value_budget);
            SlackMrkdwnText {
                kind: "mrkdwn",
                text: format!("{prefix}{escaped_value}"),
            }
        })
        .collect();
    if let Some(event_id) = &proj.event_id {
        if fields.len() < SLACK_SECTION_MAX_FIELDS {
            let prefix = "*이벤트*\n";
            let value_budget = SLACK_SECTION_FIELD_MAX_CHARS.saturating_sub(prefix.chars().count());
            fields.push(SlackMrkdwnText {
                kind: "mrkdwn",
                text: format!(
                    "{prefix}{}",
                    escape_and_truncate_slack(event_id, value_budget)
                ),
            });
        }
    }
    if !fields.is_empty() {
        blocks.push(SlackBlock::Section {
            text: None,
            fields: Some(fields),
        });
    }
    blocks.truncate(SLACK_MAX_BLOCKS);

    SlackPayload { text, blocks }
}

// ---------------------------------------------------------------------------
// Discord Execute Webhook payload builder
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
struct DiscordPayload {
    embeds: Vec<DiscordEmbed>,
    allowed_mentions: DiscordAllowedMentions,
}

/// Official Discord mention-suppression object: `"allowed_mentions": {"parse": []}`
/// suppresses user, role, and `@everyone`/`@here` mentions completely.
#[derive(Debug, Serialize)]
struct DiscordAllowedMentions {
    parse: [&'static str; 0],
}

#[derive(Debug, Serialize)]
struct DiscordEmbed {
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    fields: Vec<DiscordEmbedField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    footer: Option<DiscordEmbedFooter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<DiscordEmbedAuthor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
}

#[derive(Debug, Serialize)]
struct DiscordEmbedField {
    name: String,
    value: String,
    inline: bool,
}

#[derive(Debug, Serialize)]
struct DiscordEmbedFooter {
    text: String,
}

#[derive(Debug, Serialize)]
struct DiscordEmbedAuthor {
    name: String,
}

/// Total character count across all embeds counted by Discord's 6,000-character
/// validation rule (`title`, `description`, `field.name`, `field.value`,
/// `footer.text`, `author.name`).
pub fn discord_embeds_total_chars(embeds: &[Value]) -> usize {
    let mut total = 0usize;
    for embed in embeds {
        if let Some(s) = embed.get("title").and_then(Value::as_str) {
            total += s.chars().count();
        }
        if let Some(s) = embed.get("description").and_then(Value::as_str) {
            total += s.chars().count();
        }
        if let Some(s) = embed
            .get("footer")
            .and_then(|f| f.get("text"))
            .and_then(Value::as_str)
        {
            total += s.chars().count();
        }
        if let Some(s) = embed
            .get("author")
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
        {
            total += s.chars().count();
        }
        if let Some(fields) = embed.get("fields").and_then(Value::as_array) {
            for field in fields {
                if let Some(s) = field.get("name").and_then(Value::as_str) {
                    total += s.chars().count();
                }
                if let Some(s) = field.get("value").and_then(Value::as_str) {
                    total += s.chars().count();
                }
            }
        }
    }
    total
}

fn embed_chars(embed: &DiscordEmbed) -> usize {
    embed.title.chars().count()
        + embed
            .description
            .as_deref()
            .map_or(0, |s| s.chars().count())
        + embed.footer.as_ref().map_or(0, |f| f.text.chars().count())
        + embed.author.as_ref().map_or(0, |a| a.name.chars().count())
        + embed
            .fields
            .iter()
            .map(|f| f.name.chars().count() + f.value.chars().count())
            .sum::<usize>()
}

/// Guarantee `embed_chars(embed) <= DISCORD_EMBEDS_TOTAL_MAX_CHARS` even when
/// multiple long metadata fields combine with a maximum-length description.
fn enforce_discord_embed_budget(embed: &mut DiscordEmbed, budget: usize) {
    let mut excess = embed_chars(embed).saturating_sub(budget);
    if excess == 0 {
        return;
    }
    // 1. Trim description first (largest user-controlled region).
    if let Some(ref mut desc) = embed.description {
        let len = desc.chars().count();
        let target = len.saturating_sub(excess);
        if target == 0 {
            embed.description = None;
        } else {
            *desc = truncate_chars(desc, target);
        }
        excess = embed_chars(embed).saturating_sub(budget);
    }
    if excess == 0 {
        return;
    }
    // 2. Trim field values from last to first (minimum 1 char per Discord API).
    for field in embed.fields.iter_mut().rev() {
        if excess == 0 {
            break;
        }
        let len = field.value.chars().count();
        if len > 1 {
            let cut = excess.min(len - 1);
            field.value = truncate_chars(&field.value, len - cut);
            excess = excess.saturating_sub(cut);
        }
    }
    excess = embed_chars(embed).saturating_sub(budget);
    if excess == 0 {
        return;
    }
    // 3. Trim footer text if still over budget.
    if let Some(ref mut footer) = embed.footer {
        let len = footer.text.chars().count();
        let target = len.saturating_sub(excess);
        if target == 0 {
            embed.footer = None;
        } else {
            footer.text = truncate_chars(&footer.text, target);
        }
        excess = embed_chars(embed).saturating_sub(budget);
    }
    if excess > 0 {
        embed.fields.clear();
        let len = embed.title.chars().count();
        let target = len.saturating_sub(embed_chars(embed).saturating_sub(budget));
        embed.title = truncate_chars(&embed.title, target.max(1));
    }
}

fn build_discord_payload(event: &Value) -> DiscordPayload {
    let proj = project_event(event);
    let title = truncate_chars(proj.headline, DISCORD_EMBED_TITLE_MAX_CHARS);
    let footer_raw = match &proj.event_id {
        Some(id) => format!("oort · {id}"),
        None => "oort".to_string(),
    };
    let footer = Some(DiscordEmbedFooter {
        text: truncate_chars(&footer_raw, DISCORD_EMBED_FOOTER_TEXT_MAX_CHARS),
    });

    let fields: Vec<DiscordEmbedField> = proj
        .metadata
        .iter()
        .take(DISCORD_EMBED_MAX_FIELDS)
        .map(|(label, raw_value)| DiscordEmbedField {
            name: truncate_chars(label, DISCORD_EMBED_FIELD_NAME_MAX_CHARS),
            value: truncate_chars(raw_value, DISCORD_EMBED_FIELD_VALUE_MAX_CHARS),
            inline: true,
        })
        .collect();

    let description = proj
        .summary
        .as_deref()
        .map(|s| truncate_chars(s, DISCORD_EMBED_DESCRIPTION_MAX_CHARS));

    let mut embed = DiscordEmbed {
        title,
        description,
        fields,
        footer,
        author: None,
        timestamp: proj.occurred_at,
    };
    enforce_discord_embed_budget(&mut embed, DISCORD_EMBEDS_TOTAL_MAX_CHARS);

    let mut embeds = vec![embed];
    embeds.truncate(DISCORD_MAX_EMBEDS);

    DiscordPayload {
        embeds,
        allowed_mentions: DiscordAllowedMentions { parse: [] },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mention_event(body: &str) -> Value {
        json!({
            "schema": "momo.event.v0",
            "id": "00000000-0000-0000-0000-000000000011",
            "kind": "mention",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:00:00Z",
            "data": {
                "message_id": "00000000-0000-0000-0000-000000000011",
                "channel_id": "00000000-0000-0000-0000-000000000022",
                "seq": 42,
                "author_member_id": "00000000-0000-0000-0000-000000000033",
                "body": body,
            }
        })
    }

    fn approval_event(body: &str) -> Value {
        json!({
            "schema": "momo.event.v0",
            "id": "00000000-0000-0000-0000-000000000012",
            "kind": "approval_request",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:01:00Z",
            "data": {
                "message_id": "00000000-0000-0000-0000-000000000012",
                "channel_id": "00000000-0000-0000-0000-000000000022",
                "seq": 43,
                "run_id": "00000000-0000-0000-0000-000000000044",
                "body": body,
                "props": {"internal_secret_blob": "PROPS_MUST_NOT_DUMP"}
            }
        })
    }

    fn work_status_event() -> Value {
        json!({
            "schema": "momo.event.v0",
            "id": "00000000-0000-0000-0000-000000000013",
            "kind": "work.status_changed",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:02:00Z",
            "data": {
                "work_session_id": "00000000-0000-0000-0000-000000000013",
                "channel_id": "00000000-0000-0000-0000-000000000022",
                "tool": "codex",
                "previous_status": "running",
                "status": "completed",
                "exit_code": 0,
                "end_reason": "normal",
                "body": "INJECTED_BODY_MUST_BE_IGNORED"
            }
        })
    }

    #[test]
    fn oort_format_preserves_event_json_verbatim() {
        let ev = mention_event("hello world");
        let out = format_delivery_body(SubscriptionFormat::Oort, &ev).unwrap();
        let parsed: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(parsed, ev);
    }

    #[test]
    fn slack_escapes_all_control_characters_to_prevent_channel_and_user_pings() {
        let dangerous = "긴급 <!channel> <!here> <!everyone> <!subteam^S123|@all> <@U12345> <https://evil.test|click> A & B";
        let ev = mention_event(dangerous);
        let out = format_delivery_body(SubscriptionFormat::Slack, &ev).unwrap();
        let json: Value = serde_json::from_slice(&out.body).unwrap();

        let top_text = json["text"].as_str().expect("Slack text is required");
        assert!(!top_text.is_empty());
        assert!(!top_text.contains("<!channel>"), "{top_text}");
        assert!(!top_text.contains("<!here>"), "{top_text}");
        assert!(!top_text.contains("<!everyone>"), "{top_text}");
        assert!(!top_text.contains("<@U12345>"), "{top_text}");
        assert!(
            !top_text.contains('<'),
            "raw '<' must never reach Slack: {top_text}"
        );
        assert!(
            !top_text.contains('>'),
            "raw '>' must never reach Slack: {top_text}"
        );
        assert!(top_text.contains("&lt;!channel&gt;"), "{top_text}");
        assert!(top_text.contains("A &amp; B"), "{top_text}");

        // Check every block text/field as well.
        let blocks = json["blocks"].as_array().expect("blocks array");
        assert!(!blocks.is_empty() && blocks.len() <= SLACK_MAX_BLOCKS);
        let section_text = blocks[1]["text"]["text"].as_str().expect("section text");
        assert!(!section_text.contains('<'), "{section_text}");
        assert!(!section_text.contains('>'), "{section_text}");
        assert!(section_text.contains("&lt;!everyone&gt;"), "{section_text}");

        // Incoming webhooks forbid channel/username/icon overrides.
        for forbidden in ["channel", "username", "icon_emoji", "icon_url"] {
            assert!(json.get(forbidden).is_none(), "unexpected key {forbidden}");
        }
    }

    #[test]
    fn slack_truncates_oversized_korean_and_entity_bodies_within_official_limits() {
        // Mix multi-byte Korean characters and `<`/`>`/`&` entities well beyond 4,000 chars.
        let huge = "가나다<!channel>&".repeat(1_000);
        let ev = mention_event(&huge);
        let out = format_delivery_body(SubscriptionFormat::Slack, &ev).unwrap();
        let json: Value = serde_json::from_slice(&out.body).unwrap();

        let top_text = json["text"].as_str().unwrap();
        assert!(
            top_text.chars().count() <= SLACK_TEXT_MAX_CHARS,
            "Slack text exceeded {}: {}",
            SLACK_TEXT_MAX_CHARS,
            top_text.chars().count()
        );
        assert!(top_text.ends_with('…'));
        assert!(!top_text.contains('<') && !top_text.contains('>'));
        // Must never split an HTML entity in half.
        assert!(
            !top_text.ends_with("&am…") && !top_text.ends_with("&l…") && !top_text.ends_with("&g…")
        );

        let blocks = json["blocks"].as_array().unwrap();
        assert!(blocks.len() <= SLACK_MAX_BLOCKS);
        let header = blocks[0]["text"]["text"].as_str().unwrap();
        assert!(header.chars().count() <= SLACK_HEADER_TEXT_MAX_CHARS);
        let section = blocks[1]["text"]["text"].as_str().unwrap();
        assert!(
            section.chars().count() <= SLACK_SECTION_TEXT_MAX_CHARS,
            "Slack section exceeded {}: {}",
            SLACK_SECTION_TEXT_MAX_CHARS,
            section.chars().count()
        );
        assert!(section.ends_with('…'));
        assert!(!section.contains('<') && !section.contains('>'));
    }

    #[test]
    fn discord_always_suppresses_all_mentions_and_enforces_field_and_6000_char_limits() {
        let huge_ping =
            "@everyone @here <@123456789012345678> <@&987654321098765432> 한글본문".repeat(200);
        let ev = json!({
            "schema": "momo.event.v0",
            "id": "e".repeat(2_500),
            "kind": "mention",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:00:00Z",
            "data": {
                "message_id": "m".repeat(1_500),
                "channel_id": "c".repeat(1_500),
                "author_member_id": "a".repeat(1_500),
                "seq": 99,
                "body": huge_ping,
            }
        });
        let out = format_delivery_body(SubscriptionFormat::Discord, &ev).unwrap();
        let json: Value = serde_json::from_slice(&out.body).unwrap();

        assert_eq!(
            json["allowed_mentions"],
            json!({"parse": []}),
            "Discord payload must always suppress all mention parsing"
        );
        let embeds = json["embeds"].as_array().expect("embeds array");
        assert_eq!(embeds.len(), 1);
        assert!(embeds.len() <= DISCORD_MAX_EMBEDS);

        let embed = &embeds[0];
        let title = embed["title"].as_str().unwrap();
        assert!(title.chars().count() <= DISCORD_EMBED_TITLE_MAX_CHARS);
        if let Some(desc) = embed.get("description").and_then(Value::as_str) {
            assert!(desc.chars().count() <= DISCORD_EMBED_DESCRIPTION_MAX_CHARS);
        }
        if let Some(footer) = embed["footer"]["text"].as_str() {
            assert!(footer.chars().count() <= DISCORD_EMBED_FOOTER_TEXT_MAX_CHARS);
        }
        if let Some(fields) = embed.get("fields").and_then(Value::as_array) {
            assert!(fields.len() <= DISCORD_EMBED_MAX_FIELDS);
            for f in fields {
                assert!(
                    f["name"].as_str().unwrap().chars().count()
                        <= DISCORD_EMBED_FIELD_NAME_MAX_CHARS
                );
                assert!(
                    f["value"].as_str().unwrap().chars().count()
                        <= DISCORD_EMBED_FIELD_VALUE_MAX_CHARS
                );
            }
        }
        let total = discord_embeds_total_chars(embeds);
        assert!(
            total <= DISCORD_EMBEDS_TOTAL_MAX_CHARS,
            "Discord total embed characters {total} exceeded {DISCORD_EMBEDS_TOTAL_MAX_CHARS}"
        );
    }

    #[test]
    fn templates_differ_by_event_kind_and_respect_body_presence_and_exclusions() {
        // 1. approval_request includes body, never dumps raw props.
        let approval = approval_event("배포 승인 부탁해요");
        for fmt in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
            let rendered =
                String::from_utf8(format_delivery_body(fmt, &approval).unwrap().body).unwrap();
            assert!(rendered.contains("승인 요청"), "{fmt}: {rendered}");
            assert!(rendered.contains("배포 승인 부탁해요"), "{fmt}: {rendered}");
            assert!(
                !rendered.contains("PROPS_MUST_NOT_DUMP"),
                "{fmt}: {rendered}"
            );
        }

        // 2. work.status_changed renders status transition and ignores any body field.
        let work = work_status_event();
        for fmt in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
            let rendered =
                String::from_utf8(format_delivery_body(fmt, &work).unwrap().body).unwrap();
            assert!(rendered.contains("작업 상태 변경"), "{fmt}: {rendered}");
            assert!(
                rendered.contains("running → completed"),
                "{fmt}: {rendered}"
            );
            assert!(
                !rendered.contains("INJECTED_BODY_MUST_BE_IGNORED"),
                "{fmt}: {rendered}"
            );
        }

        // 3. When an event omits `body` (e.g. id-only subscription setting), no body block is emitted.
        let id_only = json!({
            "schema": "oort.event.v1",
            "id": "00000000-0000-0000-0000-000000000099",
            "type": "message.created",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:03:00Z",
            "data": {
                "message_id": "00000000-0000-0000-0000-000000000099",
                "channel_id": "00000000-0000-0000-0000-000000000022"
            }
        });
        let slack_id_only: Value = serde_json::from_slice(
            &format_delivery_body(SubscriptionFormat::Slack, &id_only)
                .unwrap()
                .body,
        )
        .unwrap();
        assert!(!slack_id_only["text"].as_str().unwrap().is_empty());
        // Header + metadata fields only (no body section).
        assert_eq!(slack_id_only["blocks"].as_array().unwrap().len(), 2);

        let discord_id_only: Value = serde_json::from_slice(
            &format_delivery_body(SubscriptionFormat::Discord, &id_only)
                .unwrap()
                .body,
        )
        .unwrap();
        assert!(discord_id_only["embeds"][0].get("description").is_none());

        // 4. signal.* never renders body even if injected.
        let signal = json!({
            "schema": "oort.event.v1",
            "id": "00000000-0000-0000-0000-0000000000aa",
            "type": "signal.received",
            "workspace_id": "00000000-0000-0000-0000-000000000001",
            "occurred_at": "2026-12-10T04:04:00Z",
            "data": { "body": "SIGNAL_RAW_MUST_NOT_APPEAR" }
        });
        for fmt in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
            let rendered =
                String::from_utf8(format_delivery_body(fmt, &signal).unwrap().body).unwrap();
            assert!(!rendered.contains("SIGNAL_RAW_MUST_NOT_APPEAR"));
        }

        // 5. Empty/whitespace kind falls back to "unknown" (never empty Discord field).
        let empty_kind = json!({"kind": "   ", "data": {}});
        let discord_empty: Value = serde_json::from_slice(
            &format_delivery_body(SubscriptionFormat::Discord, &empty_kind)
                .unwrap()
                .body,
        )
        .unwrap();
        assert_eq!(discord_empty["embeds"][0]["fields"][0]["value"], "unknown");
    }

    /// A kind outside the closed body list ships ids only: the marker body must
    /// be absent from the exact bytes sent, for both formats. The known kinds
    /// with the same marker are the positive control — the body still ships.
    #[test]
    fn unknown_event_kinds_ship_ids_only_while_known_kinds_keep_their_body() {
        const MARKER: &str = "UNLISTED_KIND_BODY_MARKER_6714";
        let with_kind = |kind: &str| {
            json!({
                "schema": "momo.event.v0",
                "id": "00000000-0000-0000-0000-0000000000bb",
                "kind": kind,
                "workspace_id": "00000000-0000-0000-0000-000000000001",
                "occurred_at": "2026-12-10T04:05:00Z",
                "data": {
                    "message_id": "00000000-0000-0000-0000-0000000000cc",
                    "channel_id": "00000000-0000-0000-0000-000000000022",
                    "body": MARKER,
                }
            })
        };

        for kind in [
            "message.created",
            "future.kind",
            "MENTION",
            "Approval_Request",
            "mention.created",
            "approval.requested",
            "signal.received",
        ] {
            let event = with_kind(kind);
            for fmt in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
                let bytes = format_delivery_body(fmt, &event).unwrap().body;
                let rendered = String::from_utf8(bytes).unwrap();
                assert!(
                    !rendered.contains(MARKER),
                    "{fmt} {kind}: unlisted kind leaked its body: {rendered}"
                );
                // Ids still ship so the receiver can look the event up.
                assert!(
                    rendered.contains("00000000-0000-0000-0000-0000000000cc"),
                    "{fmt} {kind}: {rendered}"
                );
            }
        }

        for kind in ["mention", "approval_request"] {
            let event = with_kind(kind);
            for fmt in [SubscriptionFormat::Slack, SubscriptionFormat::Discord] {
                let bytes = format_delivery_body(fmt, &event).unwrap().body;
                let rendered = String::from_utf8(bytes).unwrap();
                assert!(
                    rendered.contains(MARKER),
                    "{fmt} {kind}: listed kind lost its body: {rendered}"
                );
            }
        }
    }
}
