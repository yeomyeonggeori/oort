//! ADR-0250 D9/D11. The public key in a pending command is an assertion,
//! never the source of trust. Check against a fresh owner device list.
use base64::{engine::general_purpose::STANDARD, Engine};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(super) const TTL: i64 = 30_000;

// Omission is permitted. Explicit null is not an unsigned command.
fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Stop {
    pub workspace_id: Uuid,
    pub owner_id: Uuid,
    pub host_id: Uuid,
    pub project_id: Option<Uuid>,
    pub pane_id: Uuid,
    pub generation: Uuid,
    pub client_request_id: Uuid,
    pub nonce: Uuid,
    pub expires_at_ms: i64,
    #[serde(default, deserialize_with = "present")]
    pub instance_id: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub device_public_key: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub human_signature: Option<HumanSignature>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HumanSignature {
    pub device_key_id: Uuid,
    pub nonce: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Trust {
    pub instance_id: String,
    pub keys: Vec<Device>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Device {
    id: Uuid,
    workspace_id: Uuid,
    member_id: Uuid,
    public_key: String,
    alg: String,
    state: String,
    lineage_live: bool,
    can_instruct: bool,
    revoked_at_ms: Option<i64>,
}

impl Stop {
    // Remaining time changes on every poll, so keep it out of the
    // immutable command used for replay comparison. Include all socket,
    // queue, proof and verification time in the local budget.
    pub fn decode(mut value: serde_json::Value, started: Instant) -> Option<(Self, Instant)> {
        let ms = value.as_object_mut()?.remove("expiresInMs")?.as_i64()?;
        if !(1..=TTL).contains(&ms) {
            return None;
        }
        let deadline = started.checked_add(Duration::from_millis(ms as u64))?;
        let stop: Self = serde_json::from_value(value).ok()?;
        (Instant::now() < deadline && !stop.nonce.is_nil() && !stop.client_request_id.is_nil())
            .then_some((stop, deadline))
    }

    pub fn signed_bytes(&self, instance: &str, sig: &HumanSignature) -> Vec<u8> {
        let project = self
            .project_id
            .map_or_else(|| "-".into(), |p| p.to_string());
        let body = format!(r#"{{"clientRequestId":"{}"}}"#, self.client_request_id);
        let hash = hex::encode(Sha256::digest(body));
        format!("momo.human.pane.v1\n{instance}\n{}\n{project}\n{}\n{}\n{}\n{}\n{}\n{}\nstop\n-\n-\n{}\n{}\n{}\n{hash}",
            self.workspace_id, self.owner_id, self.owner_id, sig.device_key_id, self.host_id,
            self.pane_id, self.generation, self.nonce, sig.issued_at_ms, self.expires_at_ms).into_bytes()
    }

    pub fn verified(&self, trust: Option<&Trust>) -> bool {
        let Some(sig) = &self.human_signature else {
            return self.instance_id.is_none() && self.device_public_key.is_none();
        };
        let (Some(trust), Some(key)) = (trust, self.device_public_key.as_ref()) else {
            return false;
        };
        if self.instance_id.as_ref() != Some(&trust.instance_id)
            || trust.instance_id.is_empty()
            || trust.instance_id.contains(['\n', '\r'])
            || self.nonce != sig.nonce
            || self.expires_at_ms != sig.expires_at_ms
            || sig.issued_at_ms.checked_add(TTL) != Some(self.expires_at_ms)
            || !trust.keys.iter().any(|k| {
                k.id == sig.device_key_id
                    && k.workspace_id == self.workspace_id
                    && k.member_id == self.owner_id
                    && k.public_key == *key
                    && k.alg == "p256"
                    && k.lineage_live
                    && k.can_instruct
                    && matches!(k.state.as_str(), "root" | "endorsed")
                    && k.revoked_at_ms.is_none()
            })
        {
            return false;
        }
        let (Ok(bytes), Ok(signature)) = (STANDARD.decode(key), STANDARD.decode(&sig.signature))
        else {
            return false;
        };
        if bytes.len() != 33 {
            return false;
        }
        let (Ok(verifier), Ok(signature)) = (
            VerifyingKey::from_sec1_bytes(&bytes),
            Signature::from_slice(&signature),
        ) else {
            return false;
        };
        verifier
            .verify(&self.signed_bytes(&trust.instance_id, sig), &signature)
            .is_ok()
    }
}
