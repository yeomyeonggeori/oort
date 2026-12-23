//! The token of a held work-item stage (ADR-0236 D8 「증표」, #8191).
//!
//! It tells one session's hold from another's of the same person; it is no authority. Whoever shows it is still
//! judged by their own connection on every hand-over. The database keeps only [`hash_work_step_token`].

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;

const PREFIX: &str = "step_v1_";
/// 32 random bytes, base64url without padding.
const SECRET_CHARS: usize = 43;

/// A fresh random token. `Err` only when the system has no entropy.
pub fn mint_work_step_token() -> Result<String, sqlx::Error> {
    let mut secret = [0u8; 32];
    getrandom::getrandom(&mut secret)
        .map_err(|_| sqlx::Error::Protocol("entropy unavailable".into()))?;
    Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(secret)))
}

/// What the database keeps. `None` for a string that is no such token, so it is never looked up.
pub fn hash_work_step_token(token: &str) -> Option<String> {
    let secret = token.strip_prefix(PREFIX)?;
    let shaped = secret.len() == SECRET_CHARS
        && secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    shaped.then(|| momo_wire::sha256_hex(format!("momo.work_step.v1:{token}").as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_is_random_and_only_its_shape_is_hashed() {
        let (one, two) = (
            mint_work_step_token().unwrap(),
            mint_work_step_token().unwrap(),
        );
        assert_ne!(one, two);
        let hash = hash_work_step_token(&one).unwrap();
        assert_eq!(hash.len(), 64);
        assert_eq!(hash_work_step_token(&one), Some(hash.clone()));
        assert_ne!(hash_work_step_token(&two), Some(hash.clone()));
        assert!(!hash.contains(&one[PREFIX.len()..]));
        for bad in ["", "step_v1_", &one[1..], &one[..one.len() - 1], &hash] {
            assert_eq!(hash_work_step_token(bad), None, "{bad}");
        }
        assert_eq!(hash_work_step_token(&format!("{one}x")), None);
    }
}
