//! Bounded raw-JSON webhook parsing, secret redaction, string truncation, and
//! plain-text summary rendering (#6711, ADR-0115 증보 · 새 ADR 「신호」).
//!
//! Processing order is load-bearing:
//!   1. **Bounds check (reject, never truncate container structure)**: body bytes,
//!      valid UTF-8/JSON, top-level JSON object, nesting depth, total key count
//!      (including duplicate keys), key length, array length.
//!   2. **Secret redaction** (key-name rules + value-pattern rules) BEFORE any
//!      truncation or summary rendering, so a secret that starts near the string
//!      truncation boundary cannot leave an unrecognized prefix behind. A string
//!      value that itself holds a JSON object/array is parsed under the same
//!      limits and redacted with the same rules, up to
//!      `RAW_JSON_MAX_EMBEDDED_JSON_DEPTH` layers; past that, or past a limit, the
//!      whole string is replaced.
//!   3. **Single long string truncation** with an explicit `… [truncated]` marker
//!      and count (`truncated_string_count`).
//!   4. **Deterministic plain-text summary** built strictly from the redacted,
//!      truncated object, neutralizing mentions, slash commands, URLs/link
//!      previews, and Markdown syntax.

use std::fmt;

use chrono::{DateTime, Utc};
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use uuid::Uuid;

/// Maximum raw JSON body size in bytes (64 KiB; tighter than the 256 KiB transport cap).
pub const RAW_JSON_MAX_BODY_BYTES: usize = 64 * 1024;
/// Maximum JSON container nesting depth (top-level object = depth 1).
pub const RAW_JSON_MAX_DEPTH: usize = 8;
/// Maximum total object keys across the entire JSON document (duplicate keys count).
pub const RAW_JSON_MAX_KEYS: usize = 128;
/// Maximum number of elements in any single JSON array.
pub const RAW_JSON_MAX_ARRAY_LEN: usize = 50;
/// Maximum character length of any single JSON object key.
pub const RAW_JSON_MAX_KEY_CHARS: usize = 128;
/// Maximum character length kept for any single JSON string value before truncation.
pub const RAW_JSON_MAX_STRING_CHARS: usize = 1_000;
/// Suffix appended when a single string value is truncated.
pub const RAW_JSON_TRUNCATION_SUFFIX: &str = "… [truncated]";
/// Replacement text for every redacted secret value or pattern span.
pub const RAW_JSON_REDACTED_PLACEHOLDER: &str = "[REDACTED]";
/// How many layers of JSON carried inside a JSON string value are unwrapped and
/// redacted with the same rules (a string holding JSON is layer 1, a string
/// inside that holding JSON again is layer 2). A string past this many layers
/// that still parses as a JSON object or array is replaced whole by
/// [`RAW_JSON_REDACTED_PLACEHOLDER`]. Each layer is parsed under the same
/// depth / key / array / key-length limits as the body itself.
pub const RAW_JSON_MAX_EMBEDDED_JSON_DEPTH: usize = 2;
/// Maximum number of top-level fields printed in the channel plain-text summary.
pub const RAW_JSON_SUMMARY_MAX_FIELDS: usize = 8;
/// Maximum characters per field value in the channel plain-text summary.
pub const RAW_JSON_SUMMARY_VALUE_MAX_CHARS: usize = 120;
/// Maximum total characters of the channel plain-text summary message body.
pub const RAW_JSON_SUMMARY_MAX_CHARS: usize = 1_000;

/// Machine-readable refusal causes for `raw_json` ingress.
///
/// Error messages are fixed static strings and NEVER echo caller payload bytes,
/// keys, or values (prevents unredacted secrets from bouncing into error logs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawJsonError {
    EmptyBody,
    BodyTooLarge,
    InvalidJson,
    NotObject,
    DepthExceeded,
    KeysExceeded,
    ArrayTooLong,
    KeyTooLong,
}

impl RawJsonError {
    pub fn code(self) -> &'static str {
        match self {
            RawJsonError::EmptyBody | RawJsonError::InvalidJson => "webhook_payload_invalid_json",
            RawJsonError::BodyTooLarge => "webhook_payload_too_large",
            RawJsonError::NotObject => "webhook_payload_not_object",
            RawJsonError::DepthExceeded => "webhook_payload_depth_exceeded",
            RawJsonError::KeysExceeded => "webhook_payload_keys_exceeded",
            RawJsonError::ArrayTooLong => "webhook_payload_array_too_long",
            RawJsonError::KeyTooLong => "webhook_payload_key_too_long",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            RawJsonError::EmptyBody => "raw JSON webhook body must not be empty",
            RawJsonError::BodyTooLarge => "webhook body exceeds 65536 bytes",
            RawJsonError::InvalidJson => "webhook body must be valid JSON",
            RawJsonError::NotObject => "webhook body must be a JSON object",
            RawJsonError::DepthExceeded => "raw JSON payload exceeds maximum nesting depth",
            RawJsonError::KeysExceeded => "raw JSON payload exceeds maximum key count",
            RawJsonError::ArrayTooLong => "raw JSON payload exceeds maximum array length",
            RawJsonError::KeyTooLong => "raw JSON payload exceeds maximum key length",
        }
    }

    pub fn is_too_large(self) -> bool {
        self == RawJsonError::BodyTooLarge
    }
}

/// Output of parsing, redacting, truncating, and summarizing a `raw_json` delivery.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedRawJson {
    /// Server-rendered plain-text summary posted to the channel (`message.body`).
    pub summary: String,
    /// Redacted + string-truncated JSON object stored in `webhook_raw_payload.payload_json`.
    pub redacted_payload: Value,
    /// Original request body size in bytes (bounded to `1..=RAW_JSON_MAX_BODY_BYTES`).
    pub payload_bytes: usize,
    /// Number of secret keys / secret value patterns redacted before storage.
    pub redacted_count: usize,
    /// Number of individual string values truncated past `RAW_JSON_MAX_STRING_CHARS`.
    pub truncated_string_count: usize,
}

/// Parse, validate structural bounds, redact secrets, truncate long strings, and
/// render the plain-text channel summary for a `raw_json` webhook body.
pub fn parse_raw_json(data: &[u8], webhook_label: &str) -> Result<ParsedRawJson, RawJsonError> {
    let raw_map = parse_bounded_json_object(data)?;
    let mut stats = SanitizeStats::default();
    let redacted_map = redact_and_truncate_map(raw_map, &mut stats);
    let summary = render_raw_json_summary(
        &redacted_map,
        webhook_label,
        stats.redacted_count,
        stats.truncated_string_count,
    );
    Ok(ParsedRawJson {
        summary,
        redacted_payload: Value::Object(redacted_map),
        payload_bytes: data.len(),
        redacted_count: stats.redacted_count,
        truncated_string_count: stats.truncated_string_count,
    })
}

// ---------------------------------------------------------------------------
// 1. Bounded JSON deserializer (rejects overflow without truncating structure)
// ---------------------------------------------------------------------------

struct BoundsState {
    total_keys: usize,
    rejection: Option<RawJsonError>,
}

impl BoundsState {
    fn reject(&mut self, error: RawJsonError) -> de::value::Error {
        if self.rejection.is_none() {
            self.rejection = Some(error);
        }
        de::Error::custom(error.code())
    }
}

fn parse_bounded_json_object(data: &[u8]) -> Result<Map<String, Value>, RawJsonError> {
    if data.is_empty() {
        return Err(RawJsonError::EmptyBody);
    }
    if data.len() > RAW_JSON_MAX_BODY_BYTES {
        return Err(RawJsonError::BodyTooLarge);
    }
    let text = std::str::from_utf8(data).map_err(|_| RawJsonError::InvalidJson)?;
    let mut state = BoundsState {
        total_keys: 0,
        rejection: None,
    };
    let mut de = serde_json::Deserializer::from_str(text);
    let parsed = RootObjectSeed { state: &mut state }.deserialize(&mut de);
    match parsed {
        Ok(map) => {
            if de.end().is_err() {
                return Err(RawJsonError::InvalidJson);
            }
            Ok(map)
        }
        Err(_) => Err(state.rejection.unwrap_or(RawJsonError::InvalidJson)),
    }
}

struct RootObjectSeed<'a> {
    state: &'a mut BoundsState,
}

impl<'de> DeserializeSeed<'de> for RootObjectSeed<'_> {
    type Value = Map<String, Value>;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(RootObjectVisitor { state: self.state })
    }
}

struct RootObjectVisitor<'a> {
    state: &'a mut BoundsState,
}

impl<'de> Visitor<'de> for RootObjectVisitor<'_> {
    type Value = Map<String, Value>;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON object")
    }

    fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        read_bounded_map(map, 1, self.state)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(E::custom("not_object"))
    }

    fn visit_seq<A>(self, _: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let _ = self.state.reject(RawJsonError::NotObject);
        Err(de::Error::custom("not_object"))
    }
}

struct BoundedSeed<'a> {
    depth: usize,
    state: &'a mut BoundsState,
}

impl<'de> DeserializeSeed<'de> for BoundedSeed<'_> {
    type Value = Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(BoundedVisitor {
            depth: self.depth,
            state: self.state,
        })
    }
}

struct BoundedVisitor<'a> {
    depth: usize,
    state: &'a mut BoundsState,
}

impl<'de> Visitor<'de> for BoundedVisitor<'_> {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a bounded JSON value")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(Value::Bool(v))
    }

    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(Value::Number(v.into()))
    }

    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(Value::Number(v.into()))
    }

    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("non_finite_number"))
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
        if v.contains('\0') {
            let _ = self.state.reject(RawJsonError::InvalidJson);
            return Err(E::custom("nul_char"));
        }
        Ok(Value::String(v.to_string()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
        if v.contains('\0') {
            let _ = self.state.reject(RawJsonError::InvalidJson);
            return Err(E::custom("nul_char"));
        }
        Ok(Value::String(v))
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(Value::Null)
    }

    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(Value::Null)
    }

    fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        BoundedSeed {
            depth: self.depth,
            state: self.state,
        }
        .deserialize(deserializer)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let next_depth = self.depth + 1;
        if next_depth > RAW_JSON_MAX_DEPTH {
            let _ = self.state.reject(RawJsonError::DepthExceeded);
            return Err(de::Error::custom("depth_exceeded"));
        }
        let mut items = Vec::new();
        loop {
            if items.len() >= RAW_JSON_MAX_ARRAY_LEN {
                let extra = seq.next_element_seed(RejectOverflowSeed {
                    error: RawJsonError::ArrayTooLong,
                    state: self.state,
                })?;
                if extra.is_none() {
                    break;
                }
            }
            let Some(item) = seq.next_element_seed(BoundedSeed {
                depth: next_depth,
                state: self.state,
            })?
            else {
                break;
            };
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let next_depth = self.depth + 1;
        if next_depth > RAW_JSON_MAX_DEPTH {
            let _ = self.state.reject(RawJsonError::DepthExceeded);
            return Err(de::Error::custom("depth_exceeded"));
        }
        read_bounded_map(map, next_depth, self.state).map(Value::Object)
    }
}

fn read_bounded_map<'de, A>(
    mut map: A,
    current_depth: usize,
    state: &mut BoundsState,
) -> Result<Map<String, Value>, A::Error>
where
    A: MapAccess<'de>,
{
    let mut object = Map::new();
    loop {
        if state.total_keys >= RAW_JSON_MAX_KEYS {
            let extra = map.next_key_seed(RejectOverflowSeed {
                error: RawJsonError::KeysExceeded,
                state,
            })?;
            if extra.is_none() {
                break;
            }
        }
        let Some(key) = map.next_key::<String>()? else {
            break;
        };
        state.total_keys += 1;
        if state.total_keys > RAW_JSON_MAX_KEYS {
            let _ = state.reject(RawJsonError::KeysExceeded);
            return Err(de::Error::custom("keys_exceeded"));
        }
        if key.contains('\0') {
            let _ = state.reject(RawJsonError::InvalidJson);
            return Err(de::Error::custom("nul_char"));
        }
        if key.chars().count() > RAW_JSON_MAX_KEY_CHARS {
            let _ = state.reject(RawJsonError::KeyTooLong);
            return Err(de::Error::custom("key_too_long"));
        }
        let value = map.next_value_seed(BoundedSeed {
            depth: current_depth,
            state,
        })?;
        object.insert(key, value);
    }
    Ok(object)
}

/// Immediately fails deserialization if another key or array item is present,
/// avoiding allocating or recursing into an overflowing element.
struct RejectOverflowSeed<'a> {
    error: RawJsonError,
    state: &'a mut BoundsState,
}

impl<'de> DeserializeSeed<'de> for RejectOverflowSeed<'_> {
    type Value = ();

    fn deserialize<D>(self, _deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        let _ = self.state.reject(self.error);
        Err(de::Error::custom(self.error.code()))
    }
}

// ---------------------------------------------------------------------------
// 2. Secret redaction (key-name + value-pattern) & single-string truncation
// ---------------------------------------------------------------------------

#[derive(Default)]
struct SanitizeStats {
    redacted_count: usize,
    truncated_string_count: usize,
    /// How many string-wrapped JSON layers the values being sanitized sit under.
    embedded_json_depth: usize,
}

fn redact_and_truncate_map(
    map: Map<String, Value>,
    stats: &mut SanitizeStats,
) -> Map<String, Value> {
    let mut out = Map::with_capacity(map.len());
    let mut redacted_key_seq = 0usize;
    for (raw_key, value) in map {
        let key_is_secret = is_secret_key(&raw_key);
        let (safe_key, key_hits) = redact_string_patterns(&raw_key);
        let final_key = if key_hits > 0 {
            stats.redacted_count += key_hits;
            if out.contains_key(&safe_key) {
                redacted_key_seq += 1;
                format!("{safe_key}_{redacted_key_seq}")
            } else {
                safe_key
            }
        } else {
            raw_key
        };

        let sanitized = if key_is_secret {
            redact_secret_key_value(value, stats)
        } else {
            redact_and_truncate_value(value, stats)
        };
        out.insert(final_key, sanitized);
    }
    out
}

fn redact_secret_key_value(value: Value, stats: &mut SanitizeStats) -> Value {
    match value {
        Value::Null | Value::Bool(_) => value,
        Value::String(s) if s.is_empty() => Value::String(s),
        Value::Array(items) if items.is_empty() => Value::Array(items),
        Value::Object(map) if map.is_empty() => Value::Object(map),
        _ => {
            stats.redacted_count += 1;
            Value::String(RAW_JSON_REDACTED_PLACEHOLDER.to_string())
        }
    }
}

fn redact_and_truncate_value(value: Value, stats: &mut SanitizeStats) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value,
        Value::String(s) => {
            if let Some(unwrapped) = redact_embedded_json(&s, stats) {
                return unwrapped;
            }
            let (redacted, hits) = redact_string_patterns(&s);
            stats.redacted_count += hits;
            let (bounded, truncated) = truncate_long_string(redacted);
            if truncated {
                stats.truncated_string_count += 1;
            }
            Value::String(bounded)
        }
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|item| redact_and_truncate_value(item, stats))
                .collect(),
        ),
        Value::Object(map) => Value::Object(redact_and_truncate_map(map, stats)),
    }
}

/// What a string value holds when its trimmed text starts with `{` or `[`.
enum EmbeddedJson {
    /// Not a JSON object/array (or not valid JSON): the value-pattern rules apply.
    NotJson,
    /// A JSON object/array within the structural limits.
    Parsed(Value),
    /// JSON that breaks a structural limit (or holds a NUL).
    OverLimit,
}

fn parse_embedded_json(s: &str) -> EmbeddedJson {
    let trimmed = s.trim();
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return EmbeddedJson::NotJson;
    }
    let mut state = BoundsState {
        total_keys: 0,
        rejection: None,
    };
    let mut de = serde_json::Deserializer::from_str(trimmed);
    let parsed = BoundedSeed {
        depth: 0,
        state: &mut state,
    }
    .deserialize(&mut de);
    match parsed {
        Ok(value) if de.end().is_ok() => EmbeddedJson::Parsed(value),
        Ok(_) => EmbeddedJson::NotJson,
        // A recorded rejection means the text is JSON that breaks a limit (depth,
        // keys, array length, key length, or a NUL the store refuses): replaced
        // whole. A plain syntax error records nothing and stays on the
        // value-pattern path.
        Err(_) if state.rejection.is_some() => EmbeddedJson::OverLimit,
        Err(_) => EmbeddedJson::NotJson,
    }
}

/// Redact a JSON object/array carried inside a string value with the same
/// key-name and value-pattern rules, and put the result back as a string.
///
/// `None` means "not embedded JSON, or nothing in it needed redacting": the
/// caller keeps the original text and applies the value-pattern rules to it, so
/// a benign embedded document is stored byte-for-byte as sent.
fn redact_embedded_json(s: &str, stats: &mut SanitizeStats) -> Option<Value> {
    let inner = match parse_embedded_json(s) {
        EmbeddedJson::NotJson => return None,
        EmbeddedJson::OverLimit => {
            stats.redacted_count += 1;
            return Some(Value::String(RAW_JSON_REDACTED_PLACEHOLDER.to_string()));
        }
        EmbeddedJson::Parsed(inner) => inner,
    };
    if stats.embedded_json_depth >= RAW_JSON_MAX_EMBEDDED_JSON_DEPTH {
        stats.redacted_count += 1;
        return Some(Value::String(RAW_JSON_REDACTED_PLACEHOLDER.to_string()));
    }
    let mut inner_stats = SanitizeStats {
        embedded_json_depth: stats.embedded_json_depth + 1,
        ..SanitizeStats::default()
    };
    let redacted = redact_and_truncate_value(inner, &mut inner_stats);
    if inner_stats.redacted_count == 0 {
        return None;
    }
    stats.redacted_count += inner_stats.redacted_count;
    stats.truncated_string_count += inner_stats.truncated_string_count;
    let text = serde_json::to_string(&redacted)
        .unwrap_or_else(|_| RAW_JSON_REDACTED_PLACEHOLDER.to_string());
    let (bounded, truncated) = truncate_long_string(text);
    if truncated {
        stats.truncated_string_count += 1;
    }
    Some(Value::String(bounded))
}

fn truncate_long_string(s: String) -> (String, bool) {
    if s.chars().count() <= RAW_JSON_MAX_STRING_CHARS {
        return (s, false);
    }
    let mut out: String = s.chars().take(RAW_JSON_MAX_STRING_CHARS).collect();
    if let Some(open) = out.rfind('[') {
        let tail = &out[open..];
        if RAW_JSON_REDACTED_PLACEHOLDER.starts_with(tail) && tail != RAW_JSON_REDACTED_PLACEHOLDER
        {
            out.truncate(open);
        }
    }
    out.push_str(RAW_JSON_TRUNCATION_SUFFIX);
    (out, true)
}

/// Classify whether a JSON object key names a secret/credential field.
///
/// Splits camelCase, snake_case, kebab-case, and dot-separated keys into tokens
/// so `apiKey`, `client_secret`, `X-Auth-Token`, and `db.passwd` all match,
/// while benign telemetry/identifier keys (`issue_key`, `total_tokens`,
/// `token_count`, `token_expires_in`, `routing_key`) do not.
pub fn is_secret_key(key: &str) -> bool {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return false;
    }

    // Korean credential key names (excluding count/limit metadata like 토큰수/토큰한도).
    const KO_SECRET_KEYS: [&str; 6] = ["비밀번호", "패스워드", "암호", "비밀키", "시크릿", "토큰"];
    const KO_BENIGN_SUFFIXES: [&str; 4] = ["수", "개수", "한도", "만료"];
    if KO_SECRET_KEYS.iter().any(|word| trimmed.contains(word))
        && !KO_BENIGN_SUFFIXES
            .iter()
            .any(|suffix| trimmed.ends_with(suffix))
    {
        return true;
    }

    let tokens = split_key_tokens(trimmed);
    if tokens.is_empty() {
        return false;
    }
    let joined: String = tokens.concat();

    const UNCONDITIONAL_TOKENS: [&str; 22] = [
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "secret",
        "secrets",
        "credential",
        "credentials",
        "creds",
        "authorization",
        "cookie",
        "cookies",
        "bearer",
        "jwt",
        "apikey",
        "privkey",
        "csrf",
        "xsrf",
        "pem",
        "cvv",
        "cvc",
        "ssn",
    ];
    if tokens
        .iter()
        .any(|token| UNCONDITIONAL_TOKENS.contains(&token.as_str()))
    {
        return true;
    }

    const JOINED_SECRETS: [&str; 24] = [
        "apikey",
        "accesskey",
        "secretkey",
        "privatekey",
        "signingkey",
        "encryptionkey",
        "decryptionkey",
        "masterkey",
        "authkey",
        "clientkey",
        "consumerkey",
        "webhookkey",
        "servicekey",
        "sessionkey",
        "hmackey",
        "sshkey",
        "pgpkey",
        "gpgkey",
        "tlskey",
        "sslkey",
        "setcookie",
        "sessionid",
        "jsessionid",
        "phpsessid",
    ];
    if JOINED_SECRETS
        .iter()
        .any(|needle| joined == *needle || joined.ends_with(needle))
    {
        return true;
    }

    const CONNECTION_STRINGS: [&str; 6] = [
        "connectionstring",
        "databaseurl",
        "dburl",
        "redisurl",
        "mongouri",
        "mongodburi",
    ];
    if CONNECTION_STRINGS.contains(&joined.as_str()) || tokens.iter().any(|t| t == "dsn") {
        return true;
    }

    // Qualified `key` / `keys` (rejects `api_key`, `private_key`, `x_api_key`, etc.,
    // while allowing `issue_key`, `partition_key`, `sort_key`, `idempotency_key`).
    let has_key_token = tokens.iter().any(|t| t == "key" || t == "keys");
    if has_key_token {
        const KEY_QUALIFIERS: [&str; 25] = [
            "api",
            "access",
            "secret",
            "private",
            "signing",
            "encryption",
            "decryption",
            "master",
            "auth",
            "client",
            "consumer",
            "ssh",
            "pgp",
            "gpg",
            "tls",
            "ssl",
            "service",
            "webhook",
            "session",
            "hmac",
            "app",
            "bot",
            "oauth",
            "cert",
            "pem",
        ];
        if tokens.iter().any(|t| KEY_QUALIFIERS.contains(&t.as_str())) {
            return true;
        }
    }

    // `token` / `tokens` except benign telemetry/metadata fields.
    let has_token_word = tokens.iter().any(|t| t == "token" || t == "tokens");
    if has_token_word {
        const BENIGN_TOKEN_MODIFIERS: [&str; 31] = [
            "count",
            "counts",
            "used",
            "usage",
            "total",
            "prompt",
            "completion",
            "input",
            "output",
            "max",
            "min",
            "limit",
            "budget",
            "type",
            "kind",
            "ttl",
            "expiry",
            "expires",
            "expired",
            "ms",
            "sec",
            "secs",
            "seconds",
            "len",
            "length",
            "size",
            "scope",
            "scopes",
            "status",
            "state",
            "prefix",
        ];
        if !tokens
            .iter()
            .any(|t| BENIGN_TOKEN_MODIFIERS.contains(&t.as_str()))
        {
            return true;
        }
    }

    false
}

fn split_key_tokens(key: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = key.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        let is_camel_split = if idx > 0 && ch.is_ascii_uppercase() {
            let prev = chars[idx - 1];
            let next_is_lower = chars
                .get(idx + 1)
                .is_some_and(|next| next.is_ascii_lowercase());
            prev.is_ascii_lowercase()
                || prev.is_ascii_digit()
                || (prev.is_ascii_uppercase() && next_is_lower)
        } else {
            false
        };
        if is_camel_split && !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
        current.push(ch.to_ascii_lowercase());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Scan an arbitrary string for secret value patterns and replace each matched
/// credential span with `[REDACTED]`. Returns `(redacted_text, replacement_count)`.
///
/// Every index computation stays strictly aligned on UTF-8 byte boundaries
/// (ASCII-only case folding preserves exact byte lengths).
pub fn redact_string_patterns(input: &str) -> (String, usize) {
    let mut total = 0usize;
    let (s, n) = redact_pem_blocks(input);
    total += n;
    let (s, n) = redact_url_credentials(&s);
    total += n;
    let (s, n) = redact_auth_headers(&s);
    total += n;
    let (s, n) = redact_known_tokens(&s);
    total += n;
    let (s, n) = redact_inline_kv_secrets(&s);
    total += n;
    let (s, n) = redact_prose_passwords(&s);
    total += n;
    (s, total)
}

fn redact_pem_blocks(input: &str) -> (String, usize) {
    const BEGIN: &str = "-----BEGIN ";
    const PRIVATE_MARKER: &str = "PRIVATE KEY-----";
    const END_PREFIX: &str = "-----END ";

    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut count = 0usize;

    while let Some(begin_pos) = rest.find(BEGIN) {
        let after_begin = &rest[begin_pos..];
        let header_end = after_begin.find('\n').unwrap_or(after_begin.len());
        let header_line = &after_begin[..header_end];
        if header_line.contains(PRIVATE_MARKER) {
            out.push_str(&rest[..begin_pos]);
            out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
            count += 1;
            // Advance past the matching END line if present; otherwise consume the rest
            // of the unclosed PEM body so no base64 key lines survive.
            if let Some(end_rel) = after_begin[header_end..].find(END_PREFIX) {
                let end_start = header_end + end_rel;
                let tail = &after_begin[end_start..];
                if let Some(marker_rel) = tail.find(PRIVATE_MARKER) {
                    let after_end = end_start + marker_rel + PRIVATE_MARKER.len();
                    rest = &after_begin[after_end..];
                    continue;
                }
            }
            rest = "";
            break;
        }
        out.push_str(&rest[..begin_pos + BEGIN.len()]);
        rest = &rest[begin_pos + BEGIN.len()..];
    }
    out.push_str(rest);
    (out, count)
}

fn redact_url_credentials(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    let mut count = 0usize;

    while let Some(rel) = input[cursor..].find("://") {
        let sep_pos = cursor + rel;
        let scheme_start = input[..sep_pos]
            .char_indices()
            .rev()
            .find(|(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')))
            .map(|(i, c)| i + c.len_utf8())
            .unwrap_or(0);
        let scheme = &input[scheme_start..sep_pos];
        let scheme_ok = scheme
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic());

        let auth_start = sep_pos + 3;
        let after_sep = &input[auth_start..];
        let auth_len = after_sep
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | '<' | '>' | ')')
            })
            .unwrap_or(after_sep.len());
        let authority = &after_sep[..auth_len];

        if scheme_ok {
            if let Some(at_rel) = authority.rfind('@') {
                let userinfo = &authority[..at_rel];
                if userinfo != RAW_JSON_REDACTED_PLACEHOLDER {
                    if let Some((_, pass)) = userinfo.split_once(':') {
                        if !pass.is_empty() {
                            out.push_str(&input[cursor..auth_start]);
                            out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
                            out.push('@');
                            cursor = auth_start + at_rel + 1;
                            count += 1;
                            continue;
                        }
                    }
                }
            }
        }
        out.push_str(&input[cursor..auth_start]);
        cursor = auth_start;
    }
    out.push_str(&input[cursor..]);
    (out, count)
}

fn redact_auth_headers(input: &str) -> (String, usize) {
    let (after_bearer, bearer_hits) = redact_scheme_credential(input, "bearer", true);
    let (after_basic, basic_hits) = redact_scheme_credential(&after_bearer, "basic", false);
    (after_basic, bearer_hits + basic_hits)
}

fn redact_scheme_credential(input: &str, scheme: &str, is_bearer: bool) -> (String, usize) {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    let mut count = 0usize;

    while let Some(rel) = lower[cursor..].find(scheme) {
        let start = cursor + rel;
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_scheme = start + scheme.len();
        let ws_len = bytes[after_scheme..]
            .iter()
            .take_while(|b| **b == b' ' || **b == b'\t')
            .count();

        if before_ok && ws_len > 0 {
            let tok_start = after_scheme + ws_len;
            let tok_len = bytes[tok_start..]
                .iter()
                .take_while(|b| {
                    b.is_ascii_alphanumeric()
                        || matches!(**b, b'-' | b'.' | b'_' | b'~' | b'+' | b'/' | b'=')
                })
                .count();
            let token = &input[tok_start..tok_start + tok_len];
            let matched = if is_bearer {
                token.len() >= 16
            } else {
                is_likely_basic_base64(token)
            };
            if matched {
                out.push_str(&input[cursor..tok_start]);
                out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
                cursor = tok_start + tok_len;
                count += 1;
                continue;
            }
        }
        out.push_str(&input[cursor..after_scheme]);
        cursor = after_scheme;
    }
    out.push_str(&input[cursor..]);
    (out, count)
}

fn is_likely_basic_base64(token: &str) -> bool {
    if token.len() < 12
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return false;
    }
    let has_digit = token.bytes().any(|b| b.is_ascii_digit());
    let has_symbol = token.bytes().any(|b| matches!(b, b'+' | b'/' | b'='));
    let has_upper = token.bytes().any(|b| b.is_ascii_uppercase());
    let has_lower = token.bytes().any(|b| b.is_ascii_lowercase());
    // Reject plain lowercase English prose like "Basic configuration" or "Basic authentication".
    has_digit || has_symbol || (has_upper && has_lower && token.len() >= 16)
}

fn redact_known_tokens(input: &str) -> (String, usize) {
    let mut out = String::with_capacity(input.len());
    let mut count = 0usize;
    let mut token_start: Option<usize> = None;

    for (idx, ch) in input.char_indices() {
        // Deliberately exclude `/` so path-embedded secrets like `/hooks/momo_hook_v1.<token>`
        // split cleanly at the slash and match their prefix.
        let in_token = ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '~' | '+');
        match (token_start, in_token) {
            (None, true) => token_start = Some(idx),
            (Some(start), false) => {
                count += push_maybe_redacted_token(&mut out, &input[start..idx]);
                out.push(ch);
                token_start = None;
            }
            (None, false) => out.push(ch),
            (Some(_), true) => {}
        }
    }
    if let Some(start) = token_start {
        count += push_maybe_redacted_token(&mut out, &input[start..]);
    }
    (out, count)
}

fn push_maybe_redacted_token(out: &mut String, span: &str) -> usize {
    let trimmed = span.trim_end_matches('.');
    let trailing_dots = &span[trimmed.len()..];
    if looks_like_secret_token(trimmed) {
        out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
        out.push_str(trailing_dots);
        1
    } else {
        out.push_str(span);
        0
    }
}

fn looks_like_secret_token(token: &str) -> bool {
    if token.len() < 16 {
        return false;
    }

    // oort's own envelopes by shape (ADR-0162 증보 18 「가리는 자리」), then the prefixes that are not
    // envelopes.
    if momo_wire::oort_envelope::contains_oort_envelope(token) {
        return true;
    }
    const OORT_PREFIXES: [&str; 3] = ["momo_agt_", "momo_dev_", "momo_devr_"];
    if OORT_PREFIXES.iter().any(|p| token.starts_with(p)) && token.len() >= 20 {
        return true;
    }

    if token.starts_with("whsec_") && token.len() >= 16 {
        return true;
    }
    if token.starts_with("AIza") && token.len() >= 30 {
        return true;
    }
    if token.starts_with("SG.") && token.len() >= 20 && token[3..].contains('.') {
        return true;
    }

    // AWS access key IDs: exact 20 chars, AKIA/ASIA + 16 uppercase alphanumerics.
    if token.len() == 20
        && (token.starts_with("AKIA") || token.starts_with("ASIA"))
        && token[4..]
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return true;
    }

    const PREFIXES_20: [&str; 22] = [
        "sk-",
        "sk_live_",
        "sk_test_",
        "rk_live_",
        "rk_test_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
        "xapp-",
        "glpat-",
        "ya29.",
        "npm_",
        "pypi-",
        "hf_",
    ];
    if PREFIXES_20.iter().any(|p| token.starts_with(p)) && token.len() >= 20 {
        return true;
    }

    // JWT: three dot-separated base64url segments starting with `eyJ`.
    if token.starts_with("eyJ") && token.len() >= 30 {
        let mut parts = token.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            let is_b64url = |part: &str| {
                part.len() >= 6
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            };
            if is_b64url(h) && is_b64url(p) && is_b64url(s) {
                return true;
            }
        }
    }

    false
}

/// Redact inline `secret_param=<value>` (query strings, env dumps, log lines).
fn redact_inline_kv_secrets(input: &str) -> (String, usize) {
    const KEYS: [&str; 14] = [
        "access_token",
        "refresh_token",
        "id_token",
        "auth_token",
        "api_key",
        "apikey",
        "api_secret",
        "client_secret",
        "webhook_secret",
        "secret_key",
        "private_key",
        "session_token",
        "secret",
        "token",
    ];
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    let mut count = 0usize;

    while cursor < input.len() {
        let mut best: Option<(usize, usize)> = None;
        for key in KEYS {
            if let Some(rel) = lower[cursor..].find(key) {
                let pos = cursor + rel;
                let better = match best {
                    None => true,
                    Some((best_pos, best_len)) => {
                        pos < best_pos || (pos == best_pos && key.len() > best_len)
                    }
                };
                if better {
                    best = Some((pos, key.len()));
                }
            }
        }
        let Some((pos, key_len)) = best else {
            out.push_str(&input[cursor..]);
            break;
        };

        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let after_key = pos + key_len;
        let mut idx = after_key;
        while idx < bytes.len() && (bytes[idx] == b' ' || bytes[idx] == b'\t') {
            idx += 1;
        }
        if before_ok && idx < bytes.len() && (bytes[idx] == b'=' || bytes[idx] == b':') {
            idx += 1;
            while idx < bytes.len() && (bytes[idx] == b' ' || bytes[idx] == b'\t') {
                idx += 1;
            }
            if idx < bytes.len() && (bytes[idx] == b'"' || bytes[idx] == b'\'') {
                idx += 1;
            }
            let val_start = idx;
            let val_len = bytes[val_start..]
                .iter()
                .take_while(|b| {
                    b.is_ascii_alphanumeric()
                        || matches!(**b, b'-' | b'.' | b'_' | b'~' | b'+' | b'/' | b'=')
                })
                .count();
            let value = &input[val_start..val_start + val_len];
            if val_len >= 12 && value != RAW_JSON_REDACTED_PLACEHOLDER {
                out.push_str(&input[cursor..val_start]);
                out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
                cursor = val_start + val_len;
                count += 1;
                continue;
            }
        }
        out.push_str(&input[cursor..after_key]);
        cursor = after_key;
    }

    (out, count)
}

/// Prose or inline passwords (mirrors `momo-agent::memory::has_prose_password`
/// so "password is required for login" stays untouched while "password=hunter22"
/// and "비밀번호는 abc12345 입니다" are redacted).
fn redact_prose_passwords(input: &str) -> (String, usize) {
    const ASCII_KEYWORDS: [&str; 3] = ["password", "passwd", "pwd"];
    const KO_KEYWORDS: [&str; 3] = ["비밀번호", "패스워드", "암호"];

    let mut current = input.to_string();
    let mut total = 0usize;

    for kw in ASCII_KEYWORDS {
        let (next, hits) = redact_password_keyword(&current, kw, true);
        current = next;
        total += hits;
    }
    for kw in KO_KEYWORDS {
        let (next, hits) = redact_password_keyword(&current, kw, false);
        current = next;
        total += hits;
    }
    (current, total)
}

fn redact_password_keyword(input: &str, keyword: &str, ascii: bool) -> (String, usize) {
    let haystack = if ascii {
        input.to_ascii_lowercase()
    } else {
        input.to_string()
    };
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    let mut count = 0usize;

    while let Some(rel) = haystack[cursor..].find(keyword) {
        let pos = cursor + rel;
        let before_ok = !ascii || pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let after_kw = pos + keyword.len();

        if before_ok {
            let mut rest_idx = after_kw;
            // Skip leading horizontal spaces.
            while let Some(ch) = input[rest_idx..].chars().next() {
                if ch == ' ' || ch == '\t' {
                    rest_idx += ch.len_utf8();
                } else {
                    break;
                }
            }
            // Optional connector (`는`, `은`, `이`, `가`, `:`, `=`, or `is `).
            let rest = &input[rest_idx..];
            if let Some(ch) = rest.chars().next() {
                if matches!(ch, '는' | '은' | '이' | '가' | ':' | '=') {
                    rest_idx += ch.len_utf8();
                } else if rest
                    .get(..2)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("is"))
                    && rest
                        .get(2..)
                        .is_some_and(|tail| tail.starts_with([' ', '\t']))
                {
                    rest_idx += 2;
                }
            }
            while let Some(ch) = input[rest_idx..].chars().next() {
                if ch == ' ' || ch == '\t' {
                    rest_idx += ch.len_utf8();
                } else {
                    break;
                }
            }
            if let Some(ch) = input[rest_idx..].chars().next() {
                if ch == '"' || ch == '\'' {
                    rest_idx += 1;
                }
            }
            let val_start = rest_idx;
            let val_end = input[val_start..]
                .find(|c: char| {
                    c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | '&' | ')' | ']')
                })
                .map(|i| val_start + i)
                .unwrap_or(input.len());
            let token = &input[val_start..val_end];
            if is_prose_password_value(token) {
                out.push_str(&input[cursor..val_start]);
                out.push_str(RAW_JSON_REDACTED_PLACEHOLDER);
                cursor = val_end;
                count += 1;
                continue;
            }
        }
        out.push_str(&input[cursor..after_kw]);
        cursor = after_kw;
    }
    out.push_str(&input[cursor..]);
    (out, count)
}

fn is_prose_password_value(token: &str) -> bool {
    if token.is_empty() || token == RAW_JSON_REDACTED_PLACEHOLDER {
        return false;
    }
    let head_ok =
        token.chars().take(6).count() == 6 && token.chars().take(6).all(|c| c.is_ascii_graphic());
    head_ok
        && token
            .chars()
            .any(|c| c.is_ascii_digit() || "!@#$%^&*_-+=?".contains(c))
}

// ---------------------------------------------------------------------------
// 3. Deterministic plain-text summary (neutralizes mentions/commands/URLs/MD)
// ---------------------------------------------------------------------------

/// Render a deterministic plain-text summary from an ALREADY redacted and
/// string-truncated JSON object.
pub fn render_raw_json_summary(
    map: &Map<String, Value>,
    webhook_label: &str,
    redacted_count: usize,
    truncated_string_count: usize,
) -> String {
    let safe_label = {
        let cleaned = sanitize_plain_text(webhook_label, 80);
        if cleaned.is_empty() {
            "Webhook".to_string()
        } else {
            cleaned
        }
    };

    const EVENT_KEYS: [&str; 5] = ["event", "event_type", "type", "action", "kind"];
    const TITLE_KEYS: [&str; 6] = ["title", "subject", "summary", "name", "message", "text"];

    let event_pick = pick_headline_field(map, &EVENT_KEYS);
    let title_pick = pick_headline_field(map, &TITLE_KEYS);

    let headline = match (&event_pick, &title_pick) {
        (Some((_, ev)), Some((_, title))) if ev != title => format!("{ev} — {title}"),
        (_, Some((_, title))) => title.clone(),
        (Some((_, ev)), None) => ev.clone(),
        (None, None) => format!("JSON ({} fields)", map.len()),
    };

    let mut lines = Vec::new();
    lines.push(format!("Webhook ({safe_label}): {headline}"));

    let event_key = event_pick.as_ref().map(|(k, _)| k.as_str());
    let title_key = title_pick.as_ref().map(|(k, _)| k.as_str());

    let mut shown = 0usize;
    let mut remaining = 0usize;
    for (key, value) in map {
        if Some(key.as_str()) == event_key || Some(key.as_str()) == title_key {
            continue;
        }
        if shown >= RAW_JSON_SUMMARY_MAX_FIELDS {
            remaining += 1;
            continue;
        }
        let safe_key = sanitize_plain_text(key, 64);
        let safe_val = format_summary_value(value);
        lines.push(format!("· {safe_key}: {safe_val}"));
        shown += 1;
    }

    if remaining > 0 {
        lines.push(format!("· +{remaining} more fields"));
    }

    match (redacted_count > 0, truncated_string_count > 0) {
        (true, true) => lines.push(format!(
            "· redacted: {redacted_count}, truncated: {truncated_string_count}"
        )),
        (true, false) => lines.push(format!("· redacted: {redacted_count}")),
        (false, true) => lines.push(format!("· truncated: {truncated_string_count}")),
        (false, false) => {}
    }

    let joined = lines.join("\n");
    if joined.chars().count() <= RAW_JSON_SUMMARY_MAX_CHARS {
        joined
    } else {
        let mut clipped: String = joined
            .chars()
            .take(RAW_JSON_SUMMARY_MAX_CHARS - 1)
            .collect();
        clipped.push('…');
        clipped
    }
}

fn pick_headline_field(map: &Map<String, Value>, candidates: &[&str]) -> Option<(String, String)> {
    for &name in candidates {
        let Some(Value::String(raw)) = map.get(name) else {
            continue;
        };
        if raw.trim() == RAW_JSON_REDACTED_PLACEHOLDER {
            continue;
        }
        let clean = sanitize_plain_text(raw, RAW_JSON_SUMMARY_VALUE_MAX_CHARS);
        if !clean.is_empty() {
            return Some((name.to_string(), clean));
        }
    }
    None
}

fn format_summary_value(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let clean = sanitize_plain_text(s, RAW_JSON_SUMMARY_VALUE_MAX_CHARS);
            if clean.is_empty() {
                "(empty)".to_string()
            } else {
                clean
            }
        }
        Value::Array(items) => format!("({} items)", items.len()),
        Value::Object(obj) => format!("({} keys)", obj.len()),
    }
}

/// Neutralize all active chat/markdown/mention/URL/command syntax so the summary
/// is strictly plain text.
pub fn sanitize_plain_text(raw: &str, max_chars: usize) -> String {
    // 1. Strip invisible/bidi format characters FIRST so zero-width characters
    //    (e.g. `h\u{200B}ttps://`) cannot smuggle a live URI past scheme defanging,
    //    while collapsing whitespace/control chars and neutralizing mentions & Markdown.
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        if is_invisible_or_bidi(ch) {
            continue;
        }
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
            continue;
        }
        prev_space = false;
        match ch {
            '@' | '\u{FF20}' => cleaned.push_str("(at)"),
            '`' => cleaned.push('\''),
            '[' | '<' => cleaned.push('('),
            ']' | '>' => cleaned.push(')'),
            '*' => cleaned.push('\u{2217}'),
            other => cleaned.push(other),
        }
    }

    // 2. Defang active URI schemes AFTER stripping invisibles so `https://`,
    //    `http://`, and `mailto:` never trigger PG's `enqueue_unfurl_job` regex,
    //    `momo_unfurl::extract_urls`, or client bare-URL auto-linkers.
    let defanged = defang_uri_schemes(&cleaned);
    let trimmed = defanged.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else if max_chars == 0 {
        String::new()
    } else {
        let mut clipped: String = trimmed.chars().take(max_chars - 1).collect();
        clipped.push('…');
        clipped
    }
}

fn defang_uri_schemes(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while cursor < input.len() {
        let rest_lower = &lower[cursor..];
        let next = [
            ("https://", "https(:)//"),
            ("http://", "http(:)//"),
            ("mailto:", "mailto(:)"),
        ]
        .into_iter()
        .filter_map(|(needle, repl)| rest_lower.find(needle).map(|pos| (pos, needle.len(), repl)))
        .min_by_key(|(pos, _, _)| *pos);

        let Some((rel, len, repl)) = next else {
            out.push_str(&input[cursor..]);
            break;
        };
        out.push_str(&input[cursor..cursor + rel]);
        out.push_str(repl);
        cursor += rel + len;
    }
    out
}

fn is_invisible_or_bidi(ch: char) -> bool {
    matches!(
        ch,
        '\u{00AD}'
            | '\u{061C}'
            | '\u{200B}'..='\u{200F}'
            | '\u{2028}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
    )
}

// ---------------------------------------------------------------------------
// 5. Signal group key (#7093, ADR-0235 D1 · D2 · D4)
// ---------------------------------------------------------------------------

/// Same-body window, measured from the previous same-body receipt (sliding,
/// never a wall-clock bucket).
pub const SIGNAL_GROUP_WINDOW_MS: i64 = 10 * 60 * 1000;
const SIGNAL_GROUP_KEY_PREFIX: &str = "sg1:";

/// Static refusal causes; never carries payload bytes, keys, or values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalGroupError {
    InvalidPath,
    InvalidBodyDigest,
}

/// Why the configured path gave no key, so the same-body rule decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalGroupFallback {
    NoPath,
    Missing,
    NotScalar,
    Redacted,
    Truncated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalGroupBasis {
    Path,
    SameBodyNew(SignalGroupFallback),
    SameBodyJoined(SignalGroupFallback),
}

/// `key` is `sg1:` + 64 hex — a digest, so no body value can be read back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignalGroupKey {
    pub key: String,
    pub basis: SignalGroupBasis,
}

/// The latest earlier receipt on the same address with the same raw body digest.
#[derive(Debug, Clone, Copy)]
pub struct PreviousSameBody<'a> {
    pub received_at: DateTime<Utc>,
    pub group_key: &'a str,
}

/// Server-side inputs only: the address setting and the redacted object from
/// [`parse_raw_json`]. No body field can select or replace the path.
pub struct SignalGroupInput<'a> {
    pub workspace_id: Uuid,
    pub address_id: Uuid,
    /// Address setting: object keys from the root, e.g. `["ticket", "id"]`.
    pub path: Option<&'a [&'a str]>,
    pub redacted_payload: &'a Value,
    /// `crypto::sha256_hex` of the raw request body (the receipt ledger digest).
    pub body_sha256: &'a str,
    pub received_at: DateTime<Utc>,
    pub previous_same_body: Option<PreviousSameBody<'a>>,
}

/// A usable path value is the key by itself. Otherwise the raw body digest joins
/// the previous same-body receipt's group when that is at most
/// [`SIGNAL_GROUP_WINDOW_MS`] older; a masked or truncated value never groups.
pub fn compute_signal_group_key(
    input: &SignalGroupInput<'_>,
) -> Result<SignalGroupKey, SignalGroupError> {
    if !is_lower_hex_64(input.body_sha256) {
        return Err(SignalGroupError::InvalidBodyDigest);
    }
    let (ws, addr) = (input.workspace_id.as_bytes(), input.address_id.as_bytes());
    let fallback = match input.path {
        None => SignalGroupFallback::NoPath,
        Some(path) => {
            let bad_key = |k: &&str| k.is_empty() || k.chars().count() > RAW_JSON_MAX_KEY_CHARS;
            if path.is_empty() || path.len() > RAW_JSON_MAX_DEPTH || path.iter().any(bad_key) {
                return Err(SignalGroupError::InvalidPath);
            }
            match group_path_value(input.redacted_payload, path) {
                Ok(value) => {
                    let path = path.join("\u{0}");
                    let parts: [&[u8]; 5] = [b"path", ws, addr, path.as_bytes(), value.as_bytes()];
                    let key = signal_group_digest(&parts);
                    let basis = SignalGroupBasis::Path;
                    return Ok(SignalGroupKey { key, basis });
                }
                Err(reason) => reason,
            }
        }
    };
    if let Some(prev) = input.previous_same_body {
        let delta_ms = (input.received_at - prev.received_at).num_milliseconds();
        let in_window = (0..=SIGNAL_GROUP_WINDOW_MS).contains(&delta_ms);
        if in_window && is_signal_group_key(prev.group_key) {
            let basis = SignalGroupBasis::SameBodyJoined(fallback);
            let key = prev.group_key.to_owned();
            return Ok(SignalGroupKey { key, basis });
        }
    }
    let anchor = input.received_at.timestamp_micros().to_be_bytes();
    let parts: [&[u8]; 5] = [b"body", ws, addr, input.body_sha256.as_bytes(), &anchor];
    let basis = SignalGroupBasis::SameBodyNew(fallback);
    let key = signal_group_digest(&parts);
    Ok(SignalGroupKey { key, basis })
}

fn group_path_value(payload: &Value, path: &[&str]) -> Result<String, SignalGroupFallback> {
    use SignalGroupFallback as Fb;
    let mut current = payload;
    for key in path {
        current = current
            .as_object()
            .and_then(|map| map.get(*key))
            .ok_or(Fb::Missing)?;
    }
    match current {
        Value::String(s) if s.is_empty() => Err(Fb::Missing),
        Value::String(s) if s.contains(RAW_JSON_REDACTED_PLACEHOLDER) => Err(Fb::Redacted),
        Value::String(s) if s.ends_with(RAW_JSON_TRUNCATION_SUFFIX) => Err(Fb::Truncated),
        Value::String(s) => Ok(format!("s:{s}")),
        Value::Number(n) if n.is_f64() => Err(Fb::NotScalar),
        Value::Number(n) => Ok(format!("n:{n}")),
        _ => Err(Fb::NotScalar),
    }
}

/// Length-prefixed, domain-separated SHA-256, so no two part lists collide.
fn signal_group_digest(parts: &[&[u8]]) -> String {
    let mut buf = b"momo.signal.group.v1".to_vec();
    for part in parts {
        buf.extend_from_slice(&(part.len() as u64).to_be_bytes());
        buf.extend_from_slice(part);
    }
    let digest = crate::crypto::sha256_hex(&buf);
    format!("{SIGNAL_GROUP_KEY_PREFIX}{digest}")
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_signal_group_key(s: &str) -> bool {
    matches!(s.strip_prefix(SIGNAL_GROUP_KEY_PREFIX), Some(hex) if is_lower_hex_64(hex))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // -----------------------------------------------------------------------
    // Structural bounds (reject, never truncate container structure)
    // -----------------------------------------------------------------------

    #[test]
    fn accepts_exact_body_size_and_rejects_one_byte_over() {
        // Exact RAW_JSON_MAX_BODY_BYTES payload: `{"a":"..."}`
        let overhead = br#"{"a":""}"#.len();
        let exact = format!(
            r#"{{"a":"{}"}}"#,
            "x".repeat(RAW_JSON_MAX_BODY_BYTES - overhead)
        );
        assert_eq!(exact.len(), RAW_JSON_MAX_BODY_BYTES);
        let parsed = parse_raw_json(exact.as_bytes(), "Forms").expect("exact limit passes");
        assert_eq!(parsed.payload_bytes, RAW_JSON_MAX_BODY_BYTES);
        assert_eq!(parsed.truncated_string_count, 1);

        let over = format!(
            r#"{{"a":"{}"}}"#,
            "x".repeat(RAW_JSON_MAX_BODY_BYTES - overhead + 1)
        );
        assert_eq!(over.len(), RAW_JSON_MAX_BODY_BYTES + 1);
        assert_eq!(
            parse_raw_json(over.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::BodyTooLarge
        );
    }

    #[test]
    fn accepts_exact_depth_and_rejects_one_level_deeper() {
        fn nested_object(depth: usize) -> String {
            let mut s = String::new();
            for _ in 0..depth {
                s.push_str(r#"{"a":"#);
            }
            s.push('1');
            for _ in 0..depth {
                s.push('}');
            }
            s
        }

        let ok = nested_object(RAW_JSON_MAX_DEPTH);
        assert!(parse_raw_json(ok.as_bytes(), "Forms").is_ok());

        let too_deep = nested_object(RAW_JSON_MAX_DEPTH + 1);
        assert_eq!(
            parse_raw_json(too_deep.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::DepthExceeded
        );

        // Arrays also count toward nesting depth (object=1, array=2..).
        let mut array_deep = String::from(r#"{"a":"#);
        for _ in 0..RAW_JSON_MAX_DEPTH {
            array_deep.push('[');
        }
        array_deep.push('1');
        for _ in 0..RAW_JSON_MAX_DEPTH {
            array_deep.push(']');
        }
        array_deep.push('}');
        assert_eq!(
            parse_raw_json(array_deep.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::DepthExceeded
        );
    }

    #[test]
    fn accepts_exact_key_count_and_rejects_overflow_including_duplicates() {
        let exact: String = format!(
            "{{{}}}",
            (0..RAW_JSON_MAX_KEYS)
                .map(|i| format!(r#""k{i}":1"#))
                .collect::<Vec<_>>()
                .join(",")
        );
        assert!(parse_raw_json(exact.as_bytes(), "Forms").is_ok());

        let over: String = format!(
            "{{{}}}",
            (0..=RAW_JSON_MAX_KEYS)
                .map(|i| format!(r#""k{i}":1"#))
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(
            parse_raw_json(over.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::KeysExceeded
        );

        // Duplicate keys must also count toward RAW_JSON_MAX_KEYS (prevents silent collapse).
        let duplicate_over: String = format!(
            "{{{}}}",
            (0..=RAW_JSON_MAX_KEYS)
                .map(|_| r#""dup":1"#)
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(
            parse_raw_json(duplicate_over.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::KeysExceeded
        );
    }

    #[test]
    fn accepts_exact_array_length_and_rejects_one_item_over() {
        let exact = json!({ "items": (0..RAW_JSON_MAX_ARRAY_LEN).collect::<Vec<_>>() });
        assert!(parse_raw_json(exact.to_string().as_bytes(), "Forms").is_ok());

        let over = json!({ "items": (0..=RAW_JSON_MAX_ARRAY_LEN).collect::<Vec<_>>() });
        assert_eq!(
            parse_raw_json(over.to_string().as_bytes(), "Forms").unwrap_err(),
            RawJsonError::ArrayTooLong
        );
    }

    #[test]
    fn rejects_overlong_key_non_object_and_trailing_tokens() {
        let exact_key = "k".repeat(RAW_JSON_MAX_KEY_CHARS);
        let ok = format!(r#"{{"{exact_key}":1}}"#);
        assert!(parse_raw_json(ok.as_bytes(), "Forms").is_ok());

        let long_key = "k".repeat(RAW_JSON_MAX_KEY_CHARS + 1);
        let bad = format!(r#"{{"{long_key}":1}}"#);
        assert_eq!(
            parse_raw_json(bad.as_bytes(), "Forms").unwrap_err(),
            RawJsonError::KeyTooLong
        );

        for non_obj in [
            b"[1,2,3]".as_slice(),
            br#""hello""#,
            b"123",
            b"true",
            b"null",
        ] {
            assert_eq!(
                parse_raw_json(non_obj, "Forms").unwrap_err(),
                RawJsonError::NotObject
            );
        }
        assert_eq!(
            parse_raw_json(b"", "Forms").unwrap_err(),
            RawJsonError::EmptyBody
        );
        assert_eq!(
            parse_raw_json(br#"{"a":1}{"b":2}"#, "Forms").unwrap_err(),
            RawJsonError::InvalidJson
        );
    }

    // -----------------------------------------------------------------------
    // Single long string truncation + secret-before-truncation ordering
    // -----------------------------------------------------------------------

    #[test]
    fn truncates_single_long_string_with_marker_and_counts_it() {
        let exact = "가".repeat(RAW_JSON_MAX_STRING_CHARS);
        let ok = parse_raw_json(json!({ "essay": exact }).to_string().as_bytes(), "Survey")
            .expect("exact string length");
        assert_eq!(ok.truncated_string_count, 0);
        assert_eq!(
            ok.redacted_payload["essay"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            RAW_JSON_MAX_STRING_CHARS
        );

        let over = "가".repeat(RAW_JSON_MAX_STRING_CHARS + 25);
        let cut = parse_raw_json(json!({ "essay": over }).to_string().as_bytes(), "Survey")
            .expect("overlong string truncates instead of failing");
        assert_eq!(cut.truncated_string_count, 1);
        let stored = cut.redacted_payload["essay"].as_str().unwrap();
        assert!(stored.ends_with(RAW_JSON_TRUNCATION_SUFFIX), "{stored}");
        assert_eq!(
            stored.chars().count(),
            RAW_JSON_MAX_STRING_CHARS + RAW_JSON_TRUNCATION_SUFFIX.chars().count()
        );
    }

    /// ADR-0162 증보 18, IV-T27 (`every_redactor_masks_every_oort_envelope`): the invite code, the
    /// ticket, the credential, the pairing value, and the code inside an invite address.
    #[test]
    fn every_oort_envelope_is_masked() {
        let secret = ["AbCdEfGhIjKlMnOp", "QrStUvWxYz0123456789", "-_AbCdE"].concat();
        for name in ["ainv", "aclm", "agent", "pair", "oauth_at"] {
            let envelope = format!("momo_{name}_v1.00000000-0000-7000-8000-000000000001.{secret}");
            for text in [
                envelope.clone(),
                format!("초대: https://x.test/v1/agent-invites/1#{envelope} 받았어요"),
                format!("{{\"credential\":\"{envelope}\"}}"),
            ] {
                let (clean, count) = redact_string_patterns(&text);
                assert!(!clean.contains(&secret), "{clean}");
                assert_eq!(count, 1, "{text}");
            }
        }
    }

    #[test]
    fn redacts_secret_crossing_the_truncation_boundary_before_truncating() {
        // Place a token right across char 1000 so truncating first would leave a raw prefix.
        let secret = ["sk-proj-", "CANARY998877665544332211"].concat();
        let text = format!(
            "{} {secret} tail",
            "a".repeat(RAW_JSON_MAX_STRING_CHARS - 10)
        );
        let parsed =
            parse_raw_json(json!({ "note": text }).to_string().as_bytes(), "Form").expect("parsed");
        let stored = parsed.redacted_payload["note"].as_str().unwrap();
        assert_eq!(parsed.redacted_count, 1);
        assert!(
            !stored.contains("sk-proj-") && !stored.contains("CANARY"),
            "partial secret prefix leaked at truncation boundary: {stored}"
        );
    }

    // -----------------------------------------------------------------------
    // JSON carried inside a string value
    // -----------------------------------------------------------------------

    fn assert_absent(parsed: &ParsedRawJson, canary: &str) {
        let stored = parsed.redacted_payload.to_string();
        assert!(
            !stored.contains(canary),
            "{canary} kept in stored payload: {stored}"
        );
        assert!(
            !parsed.summary.contains(canary),
            "{canary} kept in summary: {}",
            parsed.summary
        );
    }

    #[test]
    fn redacts_secret_named_key_inside_string_json_in_payload_and_summary() {
        let canary = ["CANARY", "EMBEDDEDPW", "6711"].concat();
        let wrapped = json!({ "password": canary, "status": "ok" }).to_string();
        let body = json!({ "title": "Deploy", "payload": wrapped }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_absent(&parsed, &canary);
        assert_eq!(parsed.redacted_count, 1);
        // Still a string, still JSON, with the same shape and the benign field intact.
        let stored = parsed.redacted_payload["payload"].as_str().expect("string");
        let inner: Value = serde_json::from_str(stored).expect("inner JSON");
        assert_eq!(inner["password"], RAW_JSON_REDACTED_PLACEHOLDER);
        assert_eq!(inner["status"], "ok");

        // Same inside an array element, with an array as the embedded root, and
        // with whitespace around the embedded text.
        let in_array = format!("  {}\n", json!([{ "apiKey": canary }, { "n": 1 }]));
        let body = json!({ "items": [in_array] }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_absent(&parsed, &canary);
        assert_eq!(parsed.redacted_count, 1);
    }

    #[test]
    fn redacts_two_layers_of_string_json() {
        let canary = ["CANARY", "LAYER2KEY", "6711"].concat();
        let layer2 = json!({ "client_secret": canary }).to_string();
        let layer1 = json!({ "inner": layer2, "kind": "relay" }).to_string();
        let body = json!({ "outer": layer1 }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_absent(&parsed, &canary);
        assert_eq!(parsed.redacted_count, 1);
        let l1: Value =
            serde_json::from_str(parsed.redacted_payload["outer"].as_str().unwrap()).unwrap();
        assert_eq!(l1["kind"], "relay");
        let l2: Value = serde_json::from_str(l1["inner"].as_str().unwrap()).unwrap();
        assert_eq!(l2["client_secret"], RAW_JSON_REDACTED_PLACEHOLDER);
    }

    #[test]
    fn string_json_past_the_layer_or_structure_limits_is_replaced_whole() {
        // One layer past RAW_JSON_MAX_EMBEDDED_JSON_DEPTH: the innermost string is
        // replaced whole even though none of its keys is secret-named.
        let canary = ["CANARY", "LAYERPAST", "6711"].concat();
        let mut text = json!({ "note": canary }).to_string();
        for _ in 0..RAW_JSON_MAX_EMBEDDED_JSON_DEPTH {
            text = json!({ "wrap": text }).to_string();
        }
        let body = json!({ "outer": text }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_absent(&parsed, &canary);
        assert_eq!(parsed.redacted_count, 1);

        // A string holding JSON nested past RAW_JSON_MAX_DEPTH is replaced whole.
        let mut deep = json!({ "note": canary });
        for _ in 0..RAW_JSON_MAX_DEPTH {
            deep = json!([deep]);
        }
        let body = json!({ "outer": deep.to_string() }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_eq!(
            parsed.redacted_payload["outer"],
            RAW_JSON_REDACTED_PLACEHOLDER
        );
        assert_eq!(parsed.redacted_count, 1);
        assert_absent(&parsed, &canary);

        // A string holding a JSON array past RAW_JSON_MAX_ARRAY_LEN is replaced whole.
        let long: Vec<Value> = (0..=RAW_JSON_MAX_ARRAY_LEN)
            .map(|_| json!(canary))
            .collect();
        let body = json!({ "outer": Value::Array(long).to_string() }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_eq!(
            parsed.redacted_payload["outer"],
            RAW_JSON_REDACTED_PLACEHOLDER
        );
        assert_absent(&parsed, &canary);

        // A string holding JSON whose text decodes to a NUL (refused by the store) is
        // replaced whole rather than left to the value-pattern path.
        let with_nul = format!(r#"{{"note":"{canary}","x":"\u0000"}}"#);
        let body = json!({ "outer": with_nul }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_eq!(
            parsed.redacted_payload["outer"],
            RAW_JSON_REDACTED_PLACEHOLDER
        );
        assert_absent(&parsed, &canary);
    }

    #[test]
    fn benign_string_json_and_bracketed_text_are_kept_as_sent() {
        // Benign embedded JSON is stored byte-for-byte (no re-serialization).
        let benign = r#"{ "status" : "ok", "count": 1.50, "tags": ["a","b"] }"#;
        // Text that starts with a bracket but is not JSON stays on the value-pattern path.
        let log_line = "[INFO] password is required for login";
        let body = json!({ "data": benign, "line": log_line, "empty": "[]" }).to_string();
        let parsed = parse_raw_json(body.as_bytes(), "Hook").expect("parsed");
        assert_eq!(parsed.redacted_payload["data"], benign);
        assert_eq!(parsed.redacted_payload["line"], log_line);
        assert_eq!(parsed.redacted_payload["empty"], "[]");
        assert_eq!(parsed.redacted_count, 0);
        assert_eq!(parsed.truncated_string_count, 0);
    }

    // -----------------------------------------------------------------------
    // Secret redaction: positive & negative controls for every pattern
    // -----------------------------------------------------------------------

    #[test]
    fn key_name_redaction_positive_and_negative_controls() {
        // Positives
        for key in [
            "password",
            "db_passwd",
            "pwd",
            "passphrase",
            "api_key",
            "apiKey",
            "X-Api-Key",
            "clientSecret",
            "webhook_secret",
            "access_token",
            "refreshToken",
            "x-auth-token",
            "Authorization",
            "cookie",
            "set-cookie",
            "private_key",
            "signingKey",
            "credentials",
            "database_url",
            "session_id",
            "csrf_token",
            "비밀번호",
            "시크릿",
            "토큰",
        ] {
            assert!(is_secret_key(key), "expected secret key: {key}");
        }

        // Negatives
        for key in [
            "title",
            "event",
            "issue_key",
            "partition_key",
            "sort_key",
            "idempotency_key",
            "total_tokens",
            "prompt_tokens",
            "completion_tokens",
            "token_count",
            "token_type",
            "token_expires_in",
            "token_status",
            "oauth_provider",
            "토큰수",
            "customer_name",
            "amount",
        ] {
            assert!(!is_secret_key(key), "false positive on benign key: {key}");
        }
    }

    #[test]
    fn value_pattern_redaction_positive_and_negative_controls() {
        // Assemble test secrets at runtime so the source holds no scannable token.
        let jwt = [
            "eyJ0eXAiOiJKV1QifQ",
            "eyJzdWIiOiJjYW5hcnkifQ",
            "c2lnbmF0dXJlMTIzNDU2",
        ]
        .join(".");
        let positives: Vec<(&str, String, &str)> = vec![
            (
                "pem",
                [
                    "-----BEGIN RSA ",
                    "PRIVATE KEY-----\nMIIECANARYKEYBODY\n-----END RSA ",
                    "PRIVATE KEY-----",
                ]
                .concat(),
                "CANARYKEYBODY",
            ),
            (
                "url_cred",
                [
                    "postgres://app:",
                    "CANARY_DB_PW_42",
                    "@db.internal:5432/oort",
                ]
                .concat(),
                "CANARY_DB_PW_42",
            ),
            (
                "url_cred_empty_user",
                ["redis://:", "CANARY_REDIS_PW", "@10.0.0.5:6379"].concat(),
                "CANARY_REDIS_PW",
            ),
            (
                "bearer",
                ["Authorization: Bearer ", "CANARY_BEARER_TOKEN_1234567890"].concat(),
                "CANARY_BEARER_TOKEN_1234567890",
            ),
            (
                "basic",
                ["Authorization: Basic ", "dXNlcjpDQU5BUllfQkFTSUM="].concat(),
                "dXNlcjpDQU5BUllfQkFTSUM=",
            ),
            (
                "openai_sk",
                ["key=", "sk-proj-", "CANARY_OPENAI_1234567890"].concat(),
                "CANARY_OPENAI_1234567890",
            ),
            (
                "stripe_sk",
                ["sk_live_", "CANARY_STRIPE_1234567890"].concat(),
                "CANARY_STRIPE_1234567890",
            ),
            (
                "whsec",
                ["whsec_", "CANARY_WHSEC_123456"].concat(),
                "CANARY_WHSEC_123456",
            ),
            (
                "github_pat",
                ["ghp_", "CANARYGITHUBPAT1234567890"].concat(),
                "CANARYGITHUBPAT1234567890",
            ),
            (
                "slack_bot",
                ["xoxb-", "1234567890-CANARYSLACKTOKEN"].concat(),
                "CANARYSLACKTOKEN",
            ),
            (
                "aws_key",
                ["AKIA", "CANARYAWSKEY1234"].concat(),
                "CANARYAWSKEY1234",
            ),
            (
                "google_key",
                ["AIza", "SyCANARYGOOGLEKEY1234567890123456"].concat(),
                "CANARYGOOGLEKEY",
            ),
            (
                "sendgrid",
                ["SG.", "CANARYSENDGRID01", ".qrstuvwxyz012345"].concat(),
                "CANARYSENDGRID01",
            ),
            (
                "oort_hook",
                [
                    "momo_hook_v1.",
                    "00000000-0000-0000-0000-000000000001.",
                    "CANARY_OORT_HOOK_SECRET_1234567890abcdef123",
                ]
                .concat(),
                "CANARY_OORT_HOOK_SECRET",
            ),
            ("jwt", format!("jwt={jwt}"), "c2lnbmF0dXJlMTIzNDU2"),
            (
                "query_secret",
                [
                    "https://example.com/cb?api_key=",
                    "CANARY_QUERY_KEY_998877",
                    "&ok=1",
                ]
                .concat(),
                "CANARY_QUERY_KEY_998877",
            ),
            (
                "quoted_kv_secret",
                ["api_key=\"", "CANARY_QUOTED_KEY_9988", "\""].concat(),
                "CANARY_QUOTED_KEY_9988",
            ),
            (
                "prose_password_en",
                "the password is CANARY_pw99 ok".to_string(),
                "CANARY_pw99",
            ),
            (
                "quoted_password_en",
                "password=\"CANARY_QPW99\"".to_string(),
                "CANARY_QPW99",
            ),
            (
                "prose_password_ko",
                "운영 비밀번호는 CANARY9988 입니다".to_string(),
                "CANARY9988",
            ),
        ];

        for (label, sample, canary) in positives {
            let (redacted, hits) = redact_string_patterns(&sample);
            assert!(hits >= 1, "{label}: expected redaction hit on {sample:?}");
            assert!(
                !redacted.contains(canary),
                "{label}: canary {canary} survived in {redacted:?}"
            );
            assert!(
                redacted.contains(RAW_JSON_REDACTED_PLACEHOLDER),
                "{label}: placeholder missing in {redacted:?}"
            );
        }

        let negatives = [
            "배포는 금요일 10시에 한다",
            "password is required for login",
            "비밀번호는 짧게 바꾸기로 했다",
            "Basic configuration finished cleanly",
            "Bearer 토큰은 짧게",
            "the sk- prefix is documented in the runbook",
            "AKIA is the AWS access key prefix",
            "https://example.com/a?x=1&y=2",
            "https://example.com/users/alice@bob.com",
            "https://git@github.com/org/repo",
            "-----BEGIN CERTIFICATE-----\nPUBLICCERT\n-----END CERTIFICATE-----",
            "Stripe publishable key pk_live_1234567890abcdef12345678",
        ];
        for sample in negatives {
            let (redacted, hits) = redact_string_patterns(sample);
            assert_eq!(
                hits, 0,
                "false positive on benign text: {sample:?} -> {redacted:?}"
            );
            assert_eq!(redacted, sample);
        }
    }

    #[test]
    fn key_redaction_keeps_bool_and_null_and_redacts_scalars_and_subtrees() {
        let payload = json!({
            "password": "CANARY_TOP_PASSWORD",
            "has_password": true,
            "optional_secret": null,
            "credentials": { "user": "root", "pass": "CANARY_NESTED_PW" },
            "headers": {
                "Authorization": "CANARY_HEADER_AUTH",
                "Content-Type": "application/json"
            },
            "total_tokens": 42
        });
        let parsed = parse_raw_json(payload.to_string().as_bytes(), "Billing").expect("parsed");
        let serialized = parsed.redacted_payload.to_string();
        for canary in [
            "CANARY_TOP_PASSWORD",
            "CANARY_NESTED_PW",
            "CANARY_HEADER_AUTH",
        ] {
            assert!(!serialized.contains(canary), "payload leaked {canary}");
            assert!(!parsed.summary.contains(canary), "summary leaked {canary}");
        }
        assert_eq!(parsed.redacted_count, 3);
        assert_eq!(parsed.redacted_payload["password"], "[REDACTED]");
        assert_eq!(parsed.redacted_payload["has_password"], true);
        assert!(parsed.redacted_payload["optional_secret"].is_null());
        assert_eq!(parsed.redacted_payload["credentials"], "[REDACTED]");
        assert_eq!(
            parsed.redacted_payload["headers"]["Authorization"],
            "[REDACTED]"
        );
        assert_eq!(
            parsed.redacted_payload["headers"]["Content-Type"],
            "application/json"
        );
        assert_eq!(parsed.redacted_payload["total_tokens"], 42);
    }

    // -----------------------------------------------------------------------
    // Plain-text summary neutralization (mentions / commands / URLs / Markdown)
    // -----------------------------------------------------------------------

    #[test]
    fn summary_is_strictly_plain_text_without_mentions_commands_links_or_markdown() {
        let payload = json!({
            "title": "/deploy @channel @here @everyone ＠alice <@U123> <!channel> **bold** `code` [click](https://evil.example/a) http://plain.example/b mailto:ops@evil.example",
            "/cmd": "/invite @alice",
            "nested": { "deep_note": "DEEP_ONLY_VALUE_999" },
            "list": ["a", "b"]
        });
        let parsed = parse_raw_json(
            payload.to_string().as_bytes(),
            "/label @channel https://x.test",
        )
        .expect("parsed");
        let summary = &parsed.summary;

        assert!(!summary.is_empty());
        assert!(summary.chars().count() <= RAW_JSON_SUMMARY_MAX_CHARS);
        // No line may begin with `/` (slash command), `- `, `1. `, or code fence.
        for line in summary.lines() {
            assert!(!line.starts_with('/'), "slash command line: {line}");
            assert!(!line.starts_with("- "), "markdown list line: {line}");
            assert!(!line.starts_with("```"), "markdown fence line: {line}");
        }
        // No mentions (`@` or fullwidth `＠`).
        assert!(!summary.contains('@'), "ASCII @ survived: {summary}");
        assert!(
            !summary.contains('\u{FF20}'),
            "fullwidth @ survived: {summary}"
        );
        // No active URLs (would trigger PG unfurl trigger or linkify).
        let lower = summary.to_ascii_lowercase();
        assert!(!lower.contains("http://"), "http:// survived: {summary}");
        assert!(!lower.contains("https://"), "https:// survived: {summary}");
        assert!(!lower.contains("mailto:"), "mailto: survived: {summary}");
        // No Markdown formatting/link delimiters.
        for forbidden in ['`', '[', ']', '<', '>', '*'] {
            assert!(
                !summary.contains(forbidden),
                "delimiter {forbidden} survived: {summary}"
            );
        }
        // Nested object contents stay in webhook_raw_payload, NOT in the channel summary.
        assert!(
            !summary.contains("DEEP_ONLY_VALUE_999"),
            "nested raw payload leaked into summary: {summary}"
        );
        assert_eq!(
            parsed.redacted_payload["nested"]["deep_note"],
            "DEEP_ONLY_VALUE_999"
        );
    }

    #[test]
    fn hardening_regressions_utf8_boundaries_path_tokens_nul_and_zwsp_urls() {
        // 1) Multibyte Korean chars adjacent to `https://` credentials and `password` must not panic.
        let utf8_body = json!({
            "note_url": "주소https://svc:SuperSecret99@db.internal/app",
            "note_ko_neg": "password를 변경하세요",
            "note_ko_pos": "password는 Secret99! 입니다",
            "hook_url": "https://oort.example/hooks/momo_hook_v1.abcdef1234567890abcdef",
            "zwsp_url": "h\u{200B}ttps://smuggled.example/p"
        });
        let parsed = parse_raw_json(utf8_body.to_string().as_bytes(), "Hardening").expect("parsed");
        let stored = parsed.redacted_payload.to_string();
        assert!(
            !stored.contains("SuperSecret99"),
            "url cred leaked: {stored}"
        );
        assert!(
            !stored.contains("Secret99!"),
            "ko prose pw leaked: {stored}"
        );
        assert!(
            !stored.contains("momo_hook_v1.abcdef1234567890abcdef"),
            "path-embedded hook token leaked: {stored}"
        );
        assert_eq!(
            parsed.redacted_payload["note_ko_neg"],
            "password를 변경하세요"
        );
        assert!(
            !parsed.summary.to_ascii_lowercase().contains("https://"),
            "zero-width space smuggled https:// into summary: {}",
            parsed.summary
        );

        // 2) NUL bytes in JSON keys or strings fail cleanly with InvalidJson (Postgres jsonb refuses \u0000).
        assert_eq!(
            parse_raw_json(br#"{"note":"bad\u0000value"}"#, "Nul").unwrap_err(),
            RawJsonError::InvalidJson
        );
        assert_eq!(
            parse_raw_json(br#"{"bad\u0000key":"ok"}"#, "Nul").unwrap_err(),
            RawJsonError::InvalidJson
        );
    }

    // -----------------------------------------------------------------------
    // Signal group key (#7093)
    // -----------------------------------------------------------------------

    const TICKET: Option<&[&str]> = Some(&["ticket", "id"]);
    const SCOPE: (u128, u128) = (0x7093_0001, 0x7093_0002);
    /// A multiple of 600: second 0 sits on a wall-clock 10-minute boundary.
    const BASE_SECS: i64 = 1_796_000_400;
    type Prev<'a> = Option<(i64, &'a str)>;
    use SignalGroupFallback as F;

    fn try_key(
        scope: (u128, u128),
        path: Option<&[&str]>,
        body: &str,
        digest: Option<&str>,
        secs: i64,
        prev: Prev<'_>,
    ) -> Result<SignalGroupKey, SignalGroupError> {
        let at = |s: i64| DateTime::from_timestamp(BASE_SECS + s, 0).expect("time");
        let parsed = parse_raw_json(body.as_bytes(), "Inbox").expect("parsed");
        let sha = crate::crypto::sha256_hex(body.as_bytes());
        let prev_body = prev.map(|(s, group_key)| PreviousSameBody {
            received_at: at(s),
            group_key,
        });
        compute_signal_group_key(&SignalGroupInput {
            workspace_id: Uuid::from_u128(scope.0),
            address_id: Uuid::from_u128(scope.1),
            path,
            redacted_payload: &parsed.redacted_payload,
            body_sha256: digest.unwrap_or(&sha),
            received_at: at(secs),
            previous_same_body: prev_body,
        })
    }

    fn key(path: Option<&[&str]>, body: &str, secs: i64, prev: Prev<'_>) -> String {
        try_key(SCOPE, path, body, None, secs, prev)
            .expect("key")
            .key
    }

    fn basis(path: Option<&[&str]>, body: &str, secs: i64, prev: Prev<'_>) -> SignalGroupBasis {
        try_key(SCOPE, path, body, None, secs, prev)
            .expect("key")
            .basis
    }

    #[test]
    fn group_key_follows_configured_ticket_number_scoped_by_workspace_and_address() {
        let body = r#"{"ticket":{"id":"T-100"},"text":"first"}"#;
        let same = r#"{"ticket":{"id":"T-100"},"text":"other"}"#;
        let next = r#"{"ticket":{"id":"T-101"},"text":"first"}"#;
        let a = key(TICKET, body, 0, None);
        assert_eq!(a, key(TICKET, same, 7200, None));
        assert_ne!(a, key(TICKET, next, 0, None));
        assert_eq!(basis(TICKET, body, 0, None), SignalGroupBasis::Path);
        let (n1, n2) = (
            r#"{"ticket":{"id":100},"a":1}"#,
            r#"{"ticket":{"id":100},"a":2}"#,
        );
        assert_eq!(key(TICKET, n1, 0, None), key(TICKET, n2, 9, None));
        let in_scope = |s| try_key(s, TICKET, body, None, 0, None).expect("key").key;
        let (other_ws, other_addr) = (in_scope((9, SCOPE.1)), in_scope((SCOPE.0, 9)));
        assert_ne!(a, other_ws);
        assert_ne!(a, other_addr);
        assert_ne!(other_ws, other_addr);
        assert!(is_signal_group_key(&a) && !a.contains("T-100"), "{a}");
    }

    #[test]
    fn same_body_without_path_groups_within_ten_minutes_of_previous_receipt() {
        let body = r#"{"text":"printer on fire"}"#;
        let first = key(None, body, 0, None);
        let fresh = SignalGroupBasis::SameBodyNew(F::NoPath);
        let joined = SignalGroupBasis::SameBodyJoined(F::NoPath);
        assert_eq!(basis(None, body, 0, None), fresh);
        assert_eq!(key(None, body, 599, Some((0, &first))), first);
        assert_eq!(basis(None, body, 599, Some((0, &first))), joined);
        assert_ne!(key(None, body, 601, Some((0, &first))), first);
        assert_eq!(basis(None, body, 601, Some((0, &first))), fresh);
        // 2 s across a wall-clock 10-minute boundary (…:09:59 -> …:10:01) still groups.
        let before = key(None, body, 599, None);
        assert_ne!(before, first);
        assert_eq!(key(None, body, 601, Some((599, &before))), before);
        // A previous receipt from the future, or a malformed previous key, never joins.
        assert_ne!(key(None, body, 100, Some((105, &first))), first);
        assert_ne!(key(None, body, 5, Some((0, "T-100"))), "T-100");
    }

    /// #7175 (#7093 review): the same-body key is scoped like the path key, and exactly ten
    /// minutes after the previous receipt still joins (the window is inclusive).
    #[test]
    fn same_body_key_is_scoped_by_workspace_and_address_and_ten_minutes_joins() {
        let body = r#"{"text":"printer on fire"}"#;
        let in_scope = |s| try_key(s, None, body, None, 0, None).expect("key").key;
        let here = in_scope(SCOPE);
        let (other_ws, other_addr) = (in_scope((9, SCOPE.1)), in_scope((SCOPE.0, 9)));
        assert_ne!(here, other_ws);
        assert_ne!(here, other_addr);
        assert_ne!(other_ws, other_addr);
        let joined = SignalGroupBasis::SameBodyJoined(F::NoPath);
        assert_eq!(key(None, body, 600, Some((0, &here))), here);
        assert_eq!(basis(None, body, 600, Some((0, &here))), joined);
        assert_ne!(key(None, body, 601, Some((0, &here))), here);
    }

    #[test]
    fn masked_truncated_or_missing_path_values_never_merge_on_the_placeholder() {
        let (s1, s2) = ("canary7093AlphaSecretValue", "canary7093BravoSecretValue");
        let token = Some(&["ticket", "token"][..]);
        let b1 = format!(r#"{{"ticket":{{"token":"{s1}"}},"text":"shared words"}}"#);
        let b2 = b1.replace(s1, s2);
        let fresh = SignalGroupBasis::SameBodyNew;
        assert_eq!(basis(token, &b1, 0, None), fresh(F::Redacted));
        let k1 = key(token, &b1, 0, None);
        assert_ne!(k1, key(token, &b2, 0, None));
        // Positive control: the very same body retried keeps its group.
        assert_eq!(key(token, &b1, 30, Some((0, &k1))), k1);

        let long = format!(r#"{{"ticket":{{"id":"{}-one"}}}}"#, "T".repeat(1_000));
        assert_eq!(basis(TICKET, &long, 0, None), fresh(F::Truncated));
        let k3 = key(TICKET, &long, 0, None);
        assert_ne!(k3, key(TICKET, &long.replace("-one", "-two"), 0, None));

        let (m1, m2) = (r#"{"text":"a"}"#, r#"{"text":"b"}"#);
        assert_eq!(basis(TICKET, m1, 0, None), fresh(F::Missing));
        assert_ne!(key(TICKET, m1, 0, None), key(TICKET, m2, 0, None));
        let obj = r#"{"ticket":{"id":{"n":1}}}"#;
        assert_eq!(basis(TICKET, obj, 0, None), fresh(F::NotScalar));
        let big = r#"{"ticket":{"id":18446744073709551616}}"#;
        assert_eq!(basis(TICKET, big, 0, None), fresh(F::NotScalar));

        let err = |path: Option<&[&str]>, digest: Option<&str>| {
            try_key(SCOPE, path, &b1, digest, 0, None).unwrap_err()
        };
        assert_eq!(err(Some(&[]), None), SignalGroupError::InvalidPath);
        assert_eq!(err(Some(&[""]), None), SignalGroupError::InvalidPath);
        assert_eq!(err(None, Some(s1)), SignalGroupError::InvalidBodyDigest);
        let k2 = try_key(SCOPE, token, &b2, None, 0, None);
        let by_text = key(Some(&["text"]), &b1, 0, None);
        let shown = format!("{k1}{k3}{by_text}{k2:?}{:?}", err(None, Some(s1)));
        let ph = RAW_JSON_REDACTED_PLACEHOLDER;
        for needle in [s1, s2, ph, "TTTTTTTT", "shared words"] {
            assert!(!shown.contains(needle), "{needle} leaked: {shown}");
        }
    }

    #[test]
    fn body_supplied_group_key_or_assignee_cannot_steer_the_configured_path() {
        let honest = key(TICKET, r#"{"ticket":{"id":"T-1"}}"#, 0, None);
        let other = key(TICKET, r#"{"ticket":{"id":"T-2"}}"#, 0, None);
        let steer = r#"{"ticket":{"id":"T-1"},"group_key":"T-2","assignee":"T-2",
            "signal":{"group_key":"T-2"}}"#;
        assert_eq!(key(TICKET, steer, 0, None), honest);
        assert_ne!(key(TICKET, steer, 0, None), other);
        let back = r#"{"ticket":{"id":"T-2"},"group_key":"T-1","path":["group_key"]}"#;
        assert_eq!(key(TICKET, back, 0, None), other);
        // Without a path, a shared body `group_key` does not merge different bodies.
        let g = |text: &str| format!(r#"{{"group_key":"G","assignee":"m","text":"{text}"}}"#);
        assert_ne!(key(None, &g("a"), 0, None), key(None, &g("b"), 0, None));
    }
}
