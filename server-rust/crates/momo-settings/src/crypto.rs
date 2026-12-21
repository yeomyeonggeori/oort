//! Reversible symmetric encryption for the ADR-0004 증보 1 provider bearer.
//!
//! Port of Swift `Provider/ProviderLinkCrypto.swift`. The wire format is the
//! contract, not an implementation detail: migrations 039/042 store a `bytea`
//! that either server must be able to open, so the layout is byte-for-byte the
//! Swift one —
//!
//! ```text
//! byte 0        format version (0x01)
//! bytes 1..13   AES-GCM nonce (96 bit)
//! bytes 13..n   ciphertext
//! last 16 bytes GCM tag
//! ```
//!
//! …which is exactly CryptoKit's `AES.GCM.SealedBox.combined` prefixed with the
//! version byte. The key is `SHA256("momo.provider_link.key.v1\n" || masterKey)`,
//! domain-separated so a leak of one master key cannot open another's boxes.
//!
//! **The plaintext bearer never leaves this module except to its caller.** It is
//! never logged, audited, echoed, or projected — the only thing a response may
//! carry is [`masked_tail`].

use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering};

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use sha2::{Digest, Sha256};

/// Sealed-box format version. Byte 0 of the stored `bytea` (Swift :26).
pub const SEALED_BOX_VERSION: u8 = 0x01;

/// AES-GCM framing: a 96-bit nonce in front, a 128-bit tag behind.
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

/// Minimum byte length of a valid legacy v1 sealed box:
/// version (1) + nonce (12) + tag (16) + at least 1 byte of ciphertext.
pub const MIN_V1_SEALED_BOX_LEN: usize = 1 + NONCE_LEN + TAG_LEN + 1;

/// Monotonic count of [`open_bearer`] invocations across this process.
///
/// Used by read-only vault status verification (ADR-0228 D5 · 로3) to assert
/// that inspecting vault state triggers zero envelope decryptions across all
/// worker threads.
static OPEN_BEARER_CALLS: AtomicU64 = AtomicU64::new(0);

thread_local! {
    /// Per-thread [`open_bearer`] counter for parallel synchronous unit tests.
    static THREAD_OPEN_BEARER_CALLS: Cell<u64> = const { Cell::new(0) };
}

/// Total number of [`open_bearer`] calls made in this process so far.
pub fn open_bearer_call_count() -> u64 {
    OPEN_BEARER_CALLS.load(Ordering::Relaxed)
}

/// Total number of [`open_bearer`] calls made on the current OS thread so far.
pub fn thread_open_bearer_call_count() -> u64 {
    THREAD_OPEN_BEARER_CALLS.with(Cell::get)
}

/// Non-secret envelope format classification derived strictly from the leading
/// version byte and stored byte length, without decrypting any ciphertext.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeFormatKind {
    LegacyV1,
    EnvelopeV2,
    Unknown,
}

/// Classify a stored sealed-box header without reading or opening its body.
pub fn classify_sealed_box_header(version_byte: Option<u8>, byte_len: usize) -> EnvelopeFormatKind {
    if version_byte == Some(SEALED_BOX_VERSION) && byte_len >= MIN_V1_SEALED_BOX_LEN {
        EnvelopeFormatKind::LegacyV1
    } else {
        EnvelopeFormatKind::Unknown
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CryptoError {
    #[error("bearer must not be empty")]
    EmptyPlaintext,
    #[error("sealed box carries an unknown format version")]
    BadVersion,
    #[error("sealed box is malformed")]
    MalformedCiphertext,
    #[error("sealed box did not open to valid UTF-8")]
    InvalidUtf8,
}

/// `SHA256("momo.provider_link.key.v1\n" || masterKey)` (Swift :36-40).
fn symmetric_key(master_key: &str) -> Key<Aes256Gcm> {
    let mut hasher = Sha256::new();
    hasher.update(b"momo.provider_link.key.v1\n");
    hasher.update(master_key.as_bytes());
    let digest = hasher.finalize();
    *Key::<Aes256Gcm>::from_slice(&digest)
}

/// Encrypt a plaintext bearer into `version || nonce || ciphertext || tag`.
///
/// The value is trimmed first, matching Swift, so a bearer pasted with a
/// trailing newline seals to the same secret the operator meant to type.
pub fn seal_bearer(plaintext: &str, master_key: &str) -> Result<Vec<u8>, CryptoError> {
    let trimmed = plaintext.trim();
    if trimmed.is_empty() {
        return Err(CryptoError::EmptyPlaintext);
    }
    let cipher = Aes256Gcm::new(&symmetric_key(master_key));
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, trimmed.as_bytes())
        .map_err(|_| CryptoError::MalformedCiphertext)?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + ciphertext.len());
    out.push(SEALED_BOX_VERSION);
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Open a stored sealed box back to the plaintext bearer (Swift :56-70).
pub fn open_bearer(sealed: &[u8], master_key: &str) -> Result<String, CryptoError> {
    OPEN_BEARER_CALLS.fetch_add(1, Ordering::Relaxed);
    THREAD_OPEN_BEARER_CALLS.with(|count| count.set(count.get().saturating_add(1)));
    let (version, body) = sealed
        .split_first()
        .ok_or(CryptoError::MalformedCiphertext)?;
    if *version != SEALED_BOX_VERSION {
        return Err(CryptoError::BadVersion);
    }
    // nonce(12) + tag(16) is pure framing; a box with nothing beyond it cannot
    // carry a bearer, and Swift rejects the same boundary (`body.count > 28`).
    if body.len() <= NONCE_LEN + TAG_LEN {
        return Err(CryptoError::MalformedCiphertext);
    }
    let (nonce_bytes, ciphertext) = body.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new(&symmetric_key(master_key));
    let opened = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
        .map_err(|_| CryptoError::MalformedCiphertext)?;
    String::from_utf8(opened).map_err(|_| CryptoError::InvalidUtf8)
}

fn domain_key(domain: &[u8], master_key: &str) -> Key<Aes256Gcm> {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update([0]);
    hasher.update(master_key.as_bytes());
    let digest = hasher.finalize();
    *Key::<Aes256Gcm>::from_slice(&digest)
}

/// Encrypt raw bytes under a caller-chosen domain separator (`version || nonce || ciphertext || tag`,
/// with `domain` bound as both key-derivation prefix and AEAD associated data). Used for opaque
/// server-sealed tokens such as pagination cursors that must hide internal sequence numbers.
pub fn seal_domain(
    domain: &[u8],
    plaintext: &[u8],
    master_key: &str,
) -> Result<Vec<u8>, CryptoError> {
    if plaintext.is_empty() || domain.is_empty() || master_key.is_empty() {
        return Err(CryptoError::EmptyPlaintext);
    }
    let cipher = Aes256Gcm::new(&domain_key(domain, master_key));
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad: domain,
            },
        )
        .map_err(|_| CryptoError::MalformedCiphertext)?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + ciphertext.len());
    out.push(SEALED_BOX_VERSION);
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Inverse of [`seal_domain`]. Fails closed on version, framing, master-key or domain mismatch.
pub fn open_domain(domain: &[u8], sealed: &[u8], master_key: &str) -> Result<Vec<u8>, CryptoError> {
    if domain.is_empty() || master_key.is_empty() {
        return Err(CryptoError::MalformedCiphertext);
    }
    let (version, body) = sealed
        .split_first()
        .ok_or(CryptoError::MalformedCiphertext)?;
    if *version != SEALED_BOX_VERSION {
        return Err(CryptoError::BadVersion);
    }
    if body.len() <= NONCE_LEN + TAG_LEN {
        return Err(CryptoError::MalformedCiphertext);
    }
    let (nonce_bytes, ciphertext) = body.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new(&domain_key(domain, master_key));
    cipher
        .decrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: ciphertext,
                aad: domain,
            },
        )
        .map_err(|_| CryptoError::MalformedCiphertext)
}

/// The non-secret tail a GET surface may show (Swift :73-77).
///
/// A bearer shorter than 8 characters is masked **entirely**: four of six
/// characters is not a hint, it is most of the secret.
pub fn masked_tail(bearer: &str) -> Option<String> {
    let trimmed = bearer.trim();
    if trimmed.chars().count() < 8 {
        return None;
    }
    let tail: String = trimmed
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Some(tail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sealed_bearer_round_trips_under_its_own_master_key() {
        let sealed = seal_bearer("  sk-live-abcdefgh  ", "master-one").expect("seal");
        assert_eq!(sealed[0], SEALED_BOX_VERSION, "version byte leads the box");
        assert_eq!(
            open_bearer(&sealed, "master-one").expect("open"),
            "sk-live-abcdefgh",
            "the stored value is the trimmed one"
        );
    }

    /// Domain separation is the whole reason this key is derived rather than
    /// used raw: another master key must not open these boxes.
    #[test]
    fn another_master_key_cannot_open_the_box() {
        let sealed = seal_bearer("sk-live-abcdefgh", "master-one").expect("seal");
        assert_eq!(
            open_bearer(&sealed, "master-two"),
            Err(CryptoError::MalformedCiphertext)
        );
    }

    /// A tampered tag must fail, not silently return partial plaintext — that is
    /// what makes this AEAD rather than encryption.
    #[test]
    fn a_flipped_byte_fails_authentication() {
        let mut sealed = seal_bearer("sk-live-abcdefgh", "master-one").expect("seal");
        let last = sealed.len() - 1;
        sealed[last] ^= 0x01;
        assert_eq!(
            open_bearer(&sealed, "master-one"),
            Err(CryptoError::MalformedCiphertext)
        );
    }

    #[test]
    fn framing_is_policed_before_the_cipher_runs() {
        assert_eq!(open_bearer(&[], "k"), Err(CryptoError::MalformedCiphertext));
        assert_eq!(
            open_bearer(&[0x02, 0x03], "k"),
            Err(CryptoError::BadVersion)
        );
        // version + 28 framing bytes and nothing else.
        let framing_only = [vec![SEALED_BOX_VERSION], vec![0u8; NONCE_LEN + TAG_LEN]].concat();
        assert_eq!(
            open_bearer(&framing_only, "k"),
            Err(CryptoError::MalformedCiphertext)
        );
    }

    #[test]
    fn an_empty_bearer_is_refused_rather_than_sealed() {
        assert_eq!(seal_bearer("   ", "k"), Err(CryptoError::EmptyPlaintext));
    }

    /// Swift's rule, kept exactly: below 8 characters there is no safe tail.
    #[test]
    fn a_short_secret_is_masked_entirely() {
        assert_eq!(masked_tail("sk-1234"), None, "7 chars is all secret");
        assert_eq!(masked_tail("sk-12345"), Some("2345".to_string()));
        assert_eq!(
            masked_tail("  sk-live-abcdefgh  "),
            Some("efgh".to_string())
        );
        // Multi-byte input must not be sliced mid-character.
        assert_eq!(
            masked_tail("키키키키키키키키"),
            Some("키키키키".to_string())
        );
    }

    /// Two seals of the same bearer differ — the nonce is fresh per call, so the
    /// stored `bytea` never doubles as a secret-equality oracle.
    #[test]
    fn the_nonce_is_fresh_on_every_seal() {
        let first = seal_bearer("sk-live-abcdefgh", "k").expect("seal");
        let second = seal_bearer("sk-live-abcdefgh", "k").expect("seal");
        assert_ne!(first, second);
        assert_eq!(open_bearer(&first, "k"), open_bearer(&second, "k"));
    }

    #[test]
    fn domain_sealed_bytes_reject_wrong_domain_key_and_tamper() {
        let domain = b"oort/work-item-events/cursor/v1";
        let payload = b"cursor-bytes-1234";
        let sealed = seal_domain(domain, payload, "secret-a").expect("seal");
        assert_eq!(open_domain(domain, &sealed, "secret-a").unwrap(), payload);
        assert_eq!(
            open_domain(b"oort/other-domain/v1", &sealed, "secret-a"),
            Err(CryptoError::MalformedCiphertext)
        );
        assert_eq!(
            open_domain(domain, &sealed, "secret-b"),
            Err(CryptoError::MalformedCiphertext)
        );
        let mut tampered = sealed.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x80;
        assert_eq!(
            open_domain(domain, &tampered, "secret-a"),
            Err(CryptoError::MalformedCiphertext)
        );
        assert_eq!(
            seal_domain(domain, &[], "secret-a"),
            Err(CryptoError::EmptyPlaintext)
        );
    }

    #[test]
    fn sealed_box_header_classification_does_not_open_the_box() {
        let sealed = seal_bearer("sk-live-abcdefgh", "master-one").expect("seal");
        let thread_before = thread_open_bearer_call_count();
        let process_before = open_bearer_call_count();
        assert_eq!(
            classify_sealed_box_header(sealed.first().copied(), sealed.len()),
            EnvelopeFormatKind::LegacyV1
        );
        assert_eq!(
            classify_sealed_box_header(Some(SEALED_BOX_VERSION), MIN_V1_SEALED_BOX_LEN - 1),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            classify_sealed_box_header(Some(0x02), MIN_V1_SEALED_BOX_LEN + 8),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            classify_sealed_box_header(None, 0),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            thread_open_bearer_call_count(),
            thread_before,
            "header classification must not decrypt"
        );
        let _ = open_bearer(&sealed, "master-one").expect("open");
        assert_eq!(
            thread_open_bearer_call_count(),
            thread_before + 1,
            "open_bearer must increment the per-thread counter"
        );
        assert!(
            open_bearer_call_count() > process_before,
            "open_bearer must increment the process counter"
        );
    }
}
