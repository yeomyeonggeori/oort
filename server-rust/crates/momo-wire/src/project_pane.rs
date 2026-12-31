//! ADR-0250 D2/D9/D11. The socket and HTTP boundaries use the same closed messages.
//! Deliberately no free-form payload, program arguments, paths, PTY data or status text.
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    ClaudeCode,
    Codex,
    Shell,
}

impl Tool {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::Codex => "codex",
            Self::Shell => "shell",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Registration {
    pub pane_id: Uuid,
    pub generation: Uuid,
    pub project_id: Option<Uuid>,
    pub tool: Tool,
    pub label: String,
    pub host_alias: String,
}

impl Registration {
    /// Run on the Mac before signing, then again at the server before storing.
    pub fn sanitize(&mut self) -> Option<()> {
        self.label = display_name(&self.label, 80)?;
        self.host_alias = display_name(&self.host_alias, 40)?;
        Some(())
    }
}

pub fn display_name(raw: &str, max: usize) -> Option<String> {
    use crate::redact::{is_invisible, redact_credentials};
    use crate::report_text::is_unsafe_char;
    use unicode_normalization::UnicodeNormalization;
    if raw.len() > 4 * max
        || raw.chars().count() > max
        || raw.chars().any(|c| is_unsafe_char(c) || is_invisible(c))
    {
        return None;
    }
    let name = raw.trim();
    let normalized = name.nfkc().collect::<String>();
    let folded = normalized.to_ascii_lowercase();
    // Preserve case for the families whose prefix or body is case-sensitive.
    // Check split tokens too, and mask the whole field before any shortening.
    let joined: String = normalized.split_whitespace().collect();
    if [&normalized, &joined, &folded, &joined.to_ascii_lowercase()]
        .into_iter()
        .any(|value| redact_credentials(value) != *value)
        || [
            "bearer ",
            "authorization:",
            "password:",
            "token:",
            "private key",
            "api_key:",
            "apikey:",
        ]
        .iter()
        .any(|key| folded.contains(key))
        || folded.contains('=')
        || folded
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|run| run.len() >= 32)
        || folded
            .split_whitespace()
            .any(|word| word.is_ascii() && word.len() >= 32)
    {
        return Some("••••".into());
    }
    if name.is_empty() || folded.contains(['/', '\\', '@', '$', '~', ':']) {
        return None;
    }
    Some(name.to_owned())
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Observation {
    Running,
    Ended,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateReport {
    pub generation: Uuid,
    pub state: ReportState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReportState {
    Running,
    Ended,
    Withdrawn,
}

#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Activity {
    Working,
    NeedsInput,
    Done,
    Failed,
}

impl Activity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::NeedsInput => "needs_input",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopAck {
    pub pane_id: Uuid,
    pub generation: Uuid,
    pub outcome: Observation,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopProof {
    pub device_key_id: Uuid,
    pub nonce: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub signature: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopCommand {
    pub workspace_id: Uuid,
    pub project_id: Option<Uuid>,
    pub owner_id: Uuid,
    pub host_id: Uuid,
    pub pane_id: Uuid,
    pub generation: Uuid,
    pub client_request_id: Uuid,
    pub nonce: Uuid,
    pub expires_at_ms: i64,
    /// Remaining server budget at delivery. Never part of the signed statement.
    pub expires_in_ms: i64,
    #[serde(
        skip_serializing_if = "Option::is_none",
        default,
        deserialize_with = "present_proof"
    )]
    pub human_signature: Option<StopProof>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_public_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
}

// Omission is allowed. Explicit null, a partial object or an unknown field is an error.
pub fn present_proof<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<StopProof>, D::Error> {
    StopProof::deserialize(d).map(Some)
}

impl StopCommand {
    /// 17 LF-separated fields, no trailing LF. Only the request id is outside the envelope.
    pub fn signed_bytes(&self) -> Option<Vec<u8>> {
        let proof = self.human_signature.as_ref()?;
        let instance = self.instance_id.as_deref()?;
        if instance.is_empty()
            || instance.contains(['\n', '\r'])
            || proof.nonce != self.nonce
            || proof.expires_at_ms != self.expires_at_ms
            || proof.expires_at_ms.checked_sub(proof.issued_at_ms)? != 30_000
        {
            return None;
        }
        let project = self
            .project_id
            .map_or_else(|| "-".into(), |id| id.to_string());
        let digest = crate::sha256_hex(
            format!(r#"{{"clientRequestId":"{}"}}"#, self.client_request_id).as_bytes(),
        );
        Some(format!(
            "momo.human.pane.v1\n{instance}\n{}\n{project}\n{}\n{}\n{}\n{}\n{}\n{}\nstop\n-\n-\n{}\n{}\n{}\n{digest}",
            self.workspace_id,self.owner_id,self.owner_id,proof.device_key_id,self.host_id,
            self.pane_id,self.generation,self.nonce,proof.issued_at_ms,self.expires_at_ms
        ).into_bytes())
    }

    /// The caller must also check key ownership and revocation, identity, time and replay.
    pub fn valid_signature(&self) -> bool {
        match (
            &self.human_signature,
            &self.device_public_key,
            self.signed_bytes(),
        ) {
            (Some(proof), Some(key), Some(bytes)) => {
                crate::human_control::verify_p256_base64(key, &bytes, &proof.signature).is_ok()
            }
            (None, None, None) => self.instance_id.is_none(),
            _ => false,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingStops {
    pub stops: Vec<StopCommand>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_values_are_checked_before_they_leave_the_host() {
        for raw in [
            format!("토큰{}끝", "ab12".repeat(10)),
            format!("맥{}", "A".repeat(32)),
            "a-".repeat(16),
        ] {
            assert_eq!(display_name(&raw, 80).as_deref(), Some("••••"));
        }
        assert_eq!(display_name("  내 맥  ", 40).as_deref(), Some("내 맥"));
        for raw in [
            "\nname",
            "a\u{202e}b",
            "foo/bar",
            "mail@host",
            "..\\file",
            "$HOME",
            &"나".repeat(41),
        ] {
            assert!(display_name(raw, 40).is_none());
        }
        assert_eq!(
            display_name("password=example", 40).as_deref(),
            Some("••••")
        );
    }
}
