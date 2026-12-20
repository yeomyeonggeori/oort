//! The masked state of a team model key, recorded when it is sealed (#7235, ADR-0228 D4 금1 ②-2a).
//!
//! The sealing worker already knows, at seal time, the three non-secret facts a read surface shows:
//! the credential kind, the 4-character tail and whether the key is a placeholder. It stores them
//! beside the envelope (`bearer_kind` · `bearer_last4` · `bearer_unsafe`, migration 238), and the
//! API's read surfaces answer from them **without opening the envelope**. A row sealed before that
//! migration has no masked state (`bearer_kind IS NULL`); readers report it as "needs check" and
//! still open nothing.
//!
//! Every write that changes a row's credential clears the masked state in the same statement
//! (`link.rs` upserts and reseals; `replace_chain_entries` inserts fresh rows), so a stale tail can
//! never be shown for a new key.

use std::collections::HashMap;

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::link::StoredProviderLink;
use crate::model_vault::{MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2};
use crate::provider::ProviderConfig;

/// The masked state recorded at seal time. Holds no secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredKeyMask {
    /// `bearer` or `anthropic-key` (the `LinkCredential::kind_label` of the sealed key).
    pub kind: String,
    /// At most 4 characters; `None` for a key shorter than 8 characters (`masked_tail`).
    pub last4: Option<String>,
    /// Whether the sealed key is a placeholder (`is_unsafe_secret`). `None` when not judged.
    pub unsafe_secret: Option<bool>,
}

/// Record the singleton's masked state, only while it still holds `credential_id`.
pub async fn record_link_mask_in_tx(
    conn: &mut PgConnection,
    credential_id: Uuid,
    mask: &StoredKeyMask,
) -> Result<bool, DbError> {
    let done = sqlx::query(
        "UPDATE provider_link \
            SET bearer_kind = $2, bearer_last4 = $3, bearer_unsafe = $4 \
          WHERE id = true AND credential_id = $1",
    )
    .bind(credential_id)
    .bind(&mask.kind)
    .bind(mask.last4.as_deref())
    .bind(mask.unsafe_secret)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Record one fallback hop's masked state by its immutable row id.
pub async fn record_chain_mask_in_tx(
    conn: &mut PgConnection,
    id: Uuid,
    mask: &StoredKeyMask,
) -> Result<bool, DbError> {
    let done = sqlx::query(
        "UPDATE provider_link_chain \
            SET bearer_kind = $2, bearer_last4 = $3, bearer_unsafe = $4 \
          WHERE id = $1",
    )
    .bind(id)
    .bind(&mask.kind)
    .bind(mask.last4.as_deref())
    .bind(mask.unsafe_secret)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

type MaskRow = (Option<String>, Option<String>, Option<bool>);
type ChainMaskRow = (Uuid, Option<String>, Option<String>, Option<bool>);

fn from_mask_row((kind, last4, unsafe_secret): MaskRow) -> Option<StoredKeyMask> {
    kind.map(|kind| StoredKeyMask {
        kind,
        last4,
        unsafe_secret,
    })
}

/// The singleton's masked state; `None` when there is no row or it has none recorded.
pub async fn read_link_mask(conn: &mut PgConnection) -> Result<Option<StoredKeyMask>, DbError> {
    let row: Option<MaskRow> = sqlx::query_as(
        "SELECT bearer_kind, bearer_last4, bearer_unsafe FROM provider_link WHERE id = true",
    )
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.and_then(from_mask_row))
}

/// Every fallback hop's recorded masked state, by row id (hops without one are absent).
pub async fn read_chain_masks(
    conn: &mut PgConnection,
) -> Result<HashMap<Uuid, StoredKeyMask>, DbError> {
    let rows: Vec<ChainMaskRow> = sqlx::query_as(
        "SELECT id, bearer_kind, bearer_last4, bearer_unsafe FROM provider_link_chain",
    )
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, kind, last4, unsafe_secret)| {
            from_mask_row((kind, last4, unsafe_secret)).map(|mask| (id, mask))
        })
        .collect())
}

/// Is the stored envelope in a format this build knows? An unknown format is closed: no reader
/// may fall back to the env trio or a fallback hop for it.
pub fn known_envelope_format(stored: &StoredProviderLink) -> bool {
    matches!(
        stored.envelope.envelope_format,
        MODEL_ENVELOPE_FORMAT_LEGACY | MODEL_ENVELOPE_FORMAT_V2
    )
}

/// The team-key verdict from recorded masked state, opening nothing (the API's seat-time
/// record, #6772 · #7235). `None` = undecided (a row with no masked state): record nothing.
///
/// * no stored row → the env trio decides;
/// * an unknown envelope format → closed (`false`), never env;
/// * a row with a destination → the key opens unless it was recorded as a placeholder;
/// * a row without a destination → the env trio decides (as `resolve_link` does).
pub fn team_key_opens_from_mask(
    stored: Option<&StoredProviderLink>,
    mask: Option<&StoredKeyMask>,
    env: &ProviderConfig,
) -> Option<bool> {
    let Some(stored) = stored else {
        return Some(env.key_configured());
    };
    if !known_envelope_format(stored) {
        return Some(false);
    }
    let mask = mask?;
    if stored.base_url.trim().is_empty() {
        return Some(env.key_configured());
    }
    Some(mask.unsafe_secret == Some(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_vault::ModelEnvelopeColumns;
    use crate::provider::ProviderMode;

    fn env(bearer: &str) -> ProviderConfig {
        ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example/v1".into(),
            bearer: bearer.into(),
            allow_local_loopback: false,
        }
    }

    fn row(format: i16, base_url: &str) -> StoredProviderLink {
        let mut envelope = ModelEnvelopeColumns::legacy_unmigrated();
        envelope.envelope_format = format;
        StoredProviderLink {
            credential_id: Uuid::from_u128(7235),
            base_url: base_url.into(),
            bearer_ciphertext: vec![1, 2, 3],
            mode: "external-hermes".into(),
            provider_format: None,
            envelope,
            updated_by_member_id: None,
            updated_at_ms: 1,
        }
    }

    fn mask(unsafe_secret: Option<bool>) -> StoredKeyMask {
        StoredKeyMask {
            kind: "bearer".into(),
            last4: Some("7235".into()),
            unsafe_secret,
        }
    }

    #[test]
    fn the_mask_verdict_opens_nothing_and_never_falls_back_past_a_closed_row() {
        const LIVE: &str = "sk-live-0123456789abcdefghij";
        // No row: env decides.
        assert_eq!(team_key_opens_from_mask(None, None, &env(LIVE)), Some(true));
        assert_eq!(team_key_opens_from_mask(None, None, &env("")), Some(false));
        // Recorded mask on a row with a destination wins over env, both ways.
        let r = row(1, "https://link.example/v1");
        assert_eq!(
            team_key_opens_from_mask(Some(&r), Some(&mask(Some(false))), &env("")),
            Some(true)
        );
        assert_eq!(
            team_key_opens_from_mask(Some(&r), Some(&mask(Some(true))), &env(LIVE)),
            Some(false)
        );
        // An old row with no mask is undecided — not env, not true.
        assert_eq!(team_key_opens_from_mask(Some(&r), None, &env(LIVE)), None);
        // An unknown envelope format is closed even with a live env key and a recorded mask.
        let unknown = row(9, "https://link.example/v1");
        assert_eq!(
            team_key_opens_from_mask(Some(&unknown), Some(&mask(Some(false))), &env(LIVE)),
            Some(false)
        );
        assert_eq!(
            team_key_opens_from_mask(Some(&unknown), None, &env(LIVE)),
            Some(false)
        );
    }
}
