//! Shared by the server and sender integration tests. The sender has no base64 dependency.
use std::sync::LazyLock;

pub const KEY: [u8; 32] = [7u8; 32];
pub static SECRET: LazyLock<String> = LazyLock::new(|| signing_secret(KEY));

pub fn signing_secret(key: [u8; 32]) -> String {
    const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut secret = String::from("whsec_");
    // A 32-byte key always ends with a two-byte group and one padding character.
    for group in key.chunks(3) {
        let [a, b] = [group[0], group[1]];
        let c = group.get(2).copied().unwrap_or(0);
        secret.push(BASE64[(a >> 2) as usize] as char);
        secret.push(BASE64[((a & 3) << 4 | b >> 4) as usize] as char);
        secret.push(BASE64[((b & 15) << 2 | c >> 6) as usize] as char);
        secret.push(if group.len() == 3 {
            BASE64[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    secret
}
