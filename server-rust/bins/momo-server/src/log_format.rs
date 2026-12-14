//! Log line format (`LOG_FORMAT`, ADR-0234 D3 · #6857).
//!
//! * unset, empty or `text` → the human-readable format the server always had;
//! * `json` → one JSON object per line (`timestamp` · `level` · `target` · `message` ·
//!   `fields` · `spans`);
//! * anything else → the text format, and `main` says so in one line after logging starts.
//!
//! No new crate: the JSON line is built here with `serde_json`. Secrets are hidden the same way in
//! both formats because both read each field through the field's own `Debug` / `Display` —
//! the redacting `Debug` impls (`StatusSettings`, `AppState`, the sealed settings types) are
//! what keeps a secret out of a log line, in text and in JSON alike.

use std::fmt;

use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::fmt::format::{DefaultFields, Writer};
use tracing_subscriber::fmt::{
    FmtContext, FormatEvent, FormatFields, FormattedFields, SubscriberBuilder,
};
use tracing_subscriber::registry::LookupSpan;

/// Environment variable that picks the log line format.
pub const LOG_FORMAT_ENV: &str = "LOG_FORMAT";

/// The two log line formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogFormat {
    Text,
    Json,
}

/// What `LOG_FORMAT` asked for: the format to use, and whether the value could not be read
/// (then the format is [`LogFormat::Text`] and `main` logs one line saying so).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogFormatChoice {
    pub format: LogFormat,
    pub unreadable: bool,
}

/// Parse `LOG_FORMAT`. Case and surrounding spaces do not matter.
pub fn parse_log_format(raw: Option<&str>) -> LogFormatChoice {
    let value = raw.map(str::trim).unwrap_or("");
    if value.is_empty() || value.eq_ignore_ascii_case("text") {
        return LogFormatChoice {
            format: LogFormat::Text,
            unreadable: false,
        };
    }
    if value.eq_ignore_ascii_case("json") {
        return LogFormatChoice {
            format: LogFormat::Json,
            unreadable: false,
        };
    }
    LogFormatChoice {
        format: LogFormat::Text,
        unreadable: true,
    }
}

/// [`parse_log_format`] over the process environment.
pub fn log_format_from_env() -> LogFormatChoice {
    parse_log_format(std::env::var(LOG_FORMAT_ENV).ok().as_deref())
}

/// Collects an event's fields through their own `Debug` / `Display`.
#[derive(Default)]
struct JsonFields {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl JsonFields {
    fn put(&mut self, field: &Field, value: Value) {
        if field.name() == "message" {
            self.message = Some(match value {
                Value::String(text) => text,
                other => other.to_string(),
            });
        } else {
            self.fields.insert(field.name().to_string(), value);
        }
    }
}

impl Visit for JsonFields {
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.put(field, Value::String(format!("{value:?}")));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field, Value::String(value.to_string()));
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.put(field, Value::from(value));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.put(field, Value::from(value));
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.put(field, Value::from(value));
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        self.put(field, Value::from(value));
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.put(field, Value::String(value.to_string()));
    }
}

/// The JSON subscriber builder `main` starts from. ANSI colour is off: span fields are written by
/// the default field formatter, which would otherwise put terminal escape codes inside the JSON.
pub fn json_fmt() -> SubscriberBuilder<DefaultFields, JsonLines> {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .event_format(JsonLines)
}

/// One JSON object per log line.
#[derive(Debug, Default, Clone, Copy)]
pub struct JsonLines;

impl<S, N> FormatEvent<S, N> for JsonLines
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        ctx: &FmtContext<'_, S, N>,
        mut writer: Writer<'_>,
        event: &Event<'_>,
    ) -> fmt::Result {
        let metadata = event.metadata();
        let mut collected = JsonFields::default();
        event.record(&mut collected);

        let mut line = Map::new();
        line.insert(
            "timestamp".to_string(),
            Value::String(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
        );
        line.insert(
            "level".to_string(),
            Value::String(metadata.level().as_str().to_string()),
        );
        line.insert(
            "target".to_string(),
            Value::String(metadata.target().to_string()),
        );
        if let Some(message) = collected.message {
            line.insert("message".to_string(), Value::String(message));
        }
        if !collected.fields.is_empty() {
            line.insert("fields".to_string(), Value::Object(collected.fields));
        }

        // Span fields were already written by the same field formatter the text format uses.
        let mut spans = Vec::new();
        if let Some(scope) = ctx.event_scope() {
            for span in scope.from_root() {
                let mut entry = Map::new();
                entry.insert("name".to_string(), Value::String(span.name().to_string()));
                let extensions = span.extensions();
                if let Some(fields) = extensions.get::<FormattedFields<N>>() {
                    if !fields.is_empty() {
                        entry.insert("fields".to_string(), Value::String(fields.to_string()));
                    }
                }
                spans.push(Value::Object(entry));
            }
        }
        if !spans.is_empty() {
            line.insert("spans".to_string(), Value::Array(spans));
        }

        writeln!(writer, "{}", Value::Object(line))
    }
}
