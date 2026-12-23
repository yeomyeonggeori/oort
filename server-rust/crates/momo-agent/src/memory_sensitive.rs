//! Sensitive-shape input filter for team memory (ADR-0196 D4, #3168 M-6, #7367).
//!
//! Checked *before* text is sent to a model or stored as a memory item / proposal / edit.
//! Mirrors Postgres `public.mem_looks_like_secret(text)` and its five PII helpers; both sides
//! are tested against the same fixture (`tests/fixtures/memory_secret_shapes.json`).
//!
//! [`SensitiveKind`] carries only the category name — never the matched value — so callers can
//! record *why* a text was withheld without ever putting the sensitive value into logs, audits,
//! or error responses.

/// Which sensitive input shape matched. Contains only the kind name, never the matched value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SensitiveKind {
    Credential,
    Rrn,
    Frn,
    CardNumber,
    MobilePhone,
    AccountNumber,
}

impl SensitiveKind {
    /// Stable, value-free identifier suitable for structured logs and diagnostics.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Credential => "credential",
            Self::Rrn => "rrn",
            Self::Frn => "frn",
            Self::CardNumber => "card_number",
            Self::MobilePhone => "mobile_phone",
            Self::AccountNumber => "account_number",
        }
    }

    pub fn from_fixture_key(key: &str) -> Option<Self> {
        match key {
            "credential" => Some(Self::Credential),
            "rrn" => Some(Self::Rrn),
            "frn" => Some(Self::Frn),
            "card_number" => Some(Self::CardNumber),
            "mobile_phone" => Some(Self::MobilePhone),
            "account_number" => Some(Self::AccountNumber),
            _ => None,
        }
    }
}

/// Classify whether `text` carries a credential or PII shape that must stay out of memory.
/// Returns only the matched kind name; never echoes any slice of `text`.
pub fn detect_sensitive_shape(text: &str) -> Option<SensitiveKind> {
    if has_credential(text) {
        return Some(SensitiveKind::Credential);
    }
    if has_rrn(text) {
        return Some(SensitiveKind::Rrn);
    }
    if has_frn(text) {
        return Some(SensitiveKind::Frn);
    }
    if has_card_number(text) {
        return Some(SensitiveKind::CardNumber);
    }
    if has_mobile_phone(text) {
        return Some(SensitiveKind::MobilePhone);
    }
    if has_account_number(text) {
        return Some(SensitiveKind::AccountNumber);
    }
    None
}

/// Does the text look like it carries a credential or PII shape? Checked *before* a body is sent
/// to a model or persisted; a hit replaces a summary input body with a placeholder (the message
/// still counts as evidence, so deleting it still hides the digest) and refuses extracted items,
/// proposals, and edits. A conservative shape scan, not a guarantee.
pub fn looks_like_secret(text: &str) -> bool {
    detect_sensitive_shape(text).is_some()
}

// ---------------------------------------------------------------------------
// Credentials (original #3168 M-6 rules)
// ---------------------------------------------------------------------------

fn has_credential(text: &str) -> bool {
    const PREFIXES: [&str; 15] = [
        "sk-",
        "sk_live_",
        "sk_test_",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xapp-",
        "glpat-",
        "AIza",
        "AKIA",
        "ya29.",
        "SG.",
        "whsec_",
    ];
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY") {
        return true;
    }
    // oort's own envelopes, by shape (ADR-0162 증보 18 「가리는 자리」).
    if momo_wire::oort_envelope::contains_oort_envelope(text) {
        return true;
    }
    text.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | ',' | ';' | '(' | ')' | '<' | '>' | '=' | ':'
            )
    })
    .any(|token| {
        let token = token
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.');
        if token.len() < 16 {
            return false;
        }
        if PREFIXES.iter().any(|p| token.starts_with(p)) && token.len() >= 20 {
            return true;
        }
        // JWT: three base64url parts, the first starting `eyJ`.
        token.starts_with("eyJ") && token.matches('.').count() == 2
    }) || has_bearer_credential(text)
        || has_url_credential(text)
        || has_prose_password(text)
}

/// `scheme://user:pass@host` — a password inside a URL.
fn has_url_credential(text: &str) -> bool {
    text.match_indices("://").any(|(at, _)| {
        let scheme_ok = text[..at]
            .chars()
            .rev()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
            .last()
            .is_some_and(|c| c.is_ascii_alphabetic());
        let rest = &text[at + 3..];
        let authority: &str = rest
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or("");
        scheme_ok
            && authority.split_once('@').is_some_and(|(userinfo, _)| {
                userinfo
                    .split_once(':')
                    .is_some_and(|(user, pass)| !user.is_empty() && !pass.is_empty())
            })
    })
}

/// Prose such as 「비밀번호는 abc12345」 / "password is hunter22": a password keyword, an optional
/// connector, then a value whose first six characters are printable ASCII and which holds a digit
/// or a symbol (so 「비밀번호는 짧게」 and "password is required" are prose, not secrets).
fn has_prose_password(text: &str) -> bool {
    const KEYWORDS: [&str; 6] = ["비밀번호", "패스워드", "암호", "password", "passwd", "pwd"];
    let lower = text.to_lowercase();
    KEYWORDS.iter().any(|keyword| {
        lower.match_indices(keyword).any(|(at, _)| {
            let mut rest = lower[at + keyword.len()..].trim_start();
            if let Some(stripped) = rest
                .strip_prefix(['는', '은', '이', '가', ':', '='])
                .or_else(|| {
                    let after = rest.strip_prefix("is")?;
                    after.starts_with(char::is_whitespace).then_some(after)
                })
            {
                rest = stripped.trim_start();
            }
            let token = rest.split_whitespace().next().unwrap_or("");
            let head_ok = token.chars().take(6).count() == 6
                && token.chars().take(6).all(|c| c.is_ascii_graphic());
            head_ok
                && token
                    .chars()
                    .any(|c| c.is_ascii_digit() || "!@#$%^&*".contains(c))
        })
    })
}

fn has_bearer_credential(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.match_indices("bearer ").any(|(at, _)| {
        text[at + 7..].split_whitespace().next().is_some_and(|t| {
            t.len() >= 20
                && t.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-._~+/=".contains(c))
        })
    })
}

// ---------------------------------------------------------------------------
// Boundary helpers (UTF-8 safe: multi-byte sequences have bytes >= 0x80)
// ---------------------------------------------------------------------------

fn is_ascii_word_or_hyphen(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

fn left_boundary_ok(bytes: &[u8], start: usize) -> bool {
    start == 0 || !is_ascii_word_or_hyphen(bytes[start - 1])
}

fn right_boundary_ok(bytes: &[u8], end: usize) -> bool {
    end == bytes.len() || !is_ascii_word_or_hyphen(bytes[end])
}

fn phone_left_ok(bytes: &[u8], start: usize) -> bool {
    start == 0
        || !(bytes[start - 1].is_ascii_alphanumeric()
            || matches!(bytes[start - 1], b'_' | b'.' | b'-'))
}

fn phone_right_ok(bytes: &[u8], end: usize) -> bool {
    if end == bytes.len() {
        return true;
    }
    let next = bytes[end];
    if next.is_ascii_alphanumeric() || matches!(next, b'_' | b'-') {
        return false;
    }
    !(next == b'.' && bytes.get(end + 1).is_some_and(u8::is_ascii_alphanumeric))
}

fn all_digits(slice: &[u8]) -> bool {
    slice.iter().all(u8::is_ascii_digit)
}

fn strip_kr_connectors(mut s: &str, allow_hash: bool, allow_beonho: bool) -> &str {
    loop {
        let trimmed = s.trim_start();
        if trimmed.len() != s.len() {
            s = trimmed;
            continue;
        }
        if let Some(rest) = s.strip_prefix([':', '=', '은', '는', '이', '가']) {
            s = rest;
            continue;
        }
        if allow_hash {
            if let Some(rest) = s.strip_prefix('#') {
                s = rest;
                continue;
            }
        }
        if allow_beonho {
            if let Some(rest) = s.strip_prefix("번호") {
                s = rest;
                continue;
            }
        }
        return s;
    }
}

// ---------------------------------------------------------------------------
// 1. RRN (주민등록번호) & 2. FRN (외국인등록번호)
// ---------------------------------------------------------------------------

fn valid_kr_id_digits(d: &[u8; 13], is_foreigner: bool) -> bool {
    const WEIGHTS: [u32; 12] = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
    let yy = u32::from(d[0]) * 10 + u32::from(d[1]);
    let mm = u32::from(d[2]) * 10 + u32::from(d[3]);
    let dd = u32::from(d[4]) * 10 + u32::from(d[5]);
    let g = d[6];
    let century = if is_foreigner {
        match g {
            5 | 6 => 1900,
            7 | 8 => 2000,
            _ => return false,
        }
    } else {
        match g {
            1 | 2 => 1900,
            3 | 4 => 2000,
            _ => return false,
        }
    };
    if !(1..=12).contains(&mm) {
        return false;
    }
    let year = century + yy;
    let max_dd = match mm {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => return false,
    };
    if dd < 1 || dd > max_dd {
        return false;
    }
    let sum: u32 = (0..12).map(|i| u32::from(d[i]) * WEIGHTS[i]).sum();
    let expected = if is_foreigner {
        (13 - (sum % 11)) % 10
    } else {
        (11 - (sum % 11)) % 10
    };
    expected == u32::from(d[12])
}

fn parse_13_digits(a: &[u8], b: &[u8]) -> Option<[u8; 13]> {
    if a.len() != 6 || b.len() != 7 || !all_digits(a) || !all_digits(b) {
        return None;
    }
    let mut d = [0u8; 13];
    for i in 0..6 {
        d[i] = a[i] - b'0';
    }
    for i in 0..7 {
        d[6 + i] = b[i] - b'0';
    }
    Some(d)
}

fn has_kr_id(text: &str, is_foreigner: bool, keywords: &[&str]) -> bool {
    let bytes = text.as_bytes();
    // Pattern A: bare hyphenated `YYMMDD-GXXXXXX`.
    if bytes.len() >= 14 {
        for i in 0..=bytes.len() - 14 {
            if bytes[i + 6] != b'-'
                || !left_boundary_ok(bytes, i)
                || !right_boundary_ok(bytes, i + 14)
            {
                continue;
            }
            if let Some(d) = parse_13_digits(&bytes[i..i + 6], &bytes[i + 7..i + 14]) {
                if valid_kr_id_digits(&d, is_foreigner) {
                    return true;
                }
            }
        }
    }
    // Pattern B: keyword + optional connectors + `YYMMDD[ -]?GXXXXXX`.
    let lower = text.to_lowercase();
    let lbytes = lower.as_bytes();
    for &kw in keywords {
        let ascii_kw = kw.is_ascii();
        for (at, _) in lower.match_indices(kw) {
            if ascii_kw && at > 0 && lbytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let rest = strip_kr_connectors(&lower[at + kw.len()..], false, false);
            let rb = rest.as_bytes();
            if rb.len() >= 14
                && matches!(rb[6], b'-' | b' ')
                && right_boundary_ok(rb, 14)
                && parse_13_digits(&rb[..6], &rb[7..14])
                    .is_some_and(|d| valid_kr_id_digits(&d, is_foreigner))
            {
                return true;
            }
            if rb.len() >= 13
                && right_boundary_ok(rb, 13)
                && parse_13_digits(&rb[..6], &rb[6..13])
                    .is_some_and(|d| valid_kr_id_digits(&d, is_foreigner))
            {
                return true;
            }
        }
    }
    false
}

fn has_rrn(text: &str) -> bool {
    has_kr_id(
        text,
        false,
        &["주민등록번호", "주민번호", "주민등록", "rrn"],
    )
}

fn has_frn(text: &str) -> bool {
    has_kr_id(
        text,
        true,
        &["외국인등록번호", "외국인번호", "외국인등록", "frn"],
    )
}

// ---------------------------------------------------------------------------
// 3. Card Number (Luhn + IIN/BIN)
// ---------------------------------------------------------------------------

fn valid_card_digits(digits: &[u8]) -> bool {
    let len = digits.len();
    if !(14..=16).contains(&len) {
        return false;
    }
    if digits.iter().all(|&d| d == digits[0]) {
        return false;
    }
    let iin4 = u32::from(digits[0]) * 1000
        + u32::from(digits[1]) * 100
        + u32::from(digits[2]) * 10
        + u32::from(digits[3]);
    let iin_ok = match len {
        14 => {
            digits[0] == 3 && ((digits[1] == 0 && digits[2] <= 5) || matches!(digits[1], 6 | 8 | 9))
        }
        15 => digits[0] == 3 && matches!(digits[1], 4 | 7),
        16 => {
            digits[0] == 4
                || matches!(digits[0], 5 | 6 | 9)
                || (2221..=2720).contains(&iin4)
                || (3528..=3589).contains(&iin4)
        }
        _ => false,
    };
    if !iin_ok {
        return false;
    }
    let mut sum: u32 = 0;
    let mut double = false;
    for &digit in digits.iter().rev() {
        let mut v = u32::from(digit);
        if double {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
        double = !double;
    }
    sum.is_multiple_of(10)
}

fn match_grouped_card_at(bytes: &[u8], i: usize, groups: &[usize]) -> bool {
    let sep_count = groups.len() - 1;
    let total_len: usize = groups.iter().sum::<usize>() + sep_count;
    if i + total_len > bytes.len()
        || !left_boundary_ok(bytes, i)
        || !right_boundary_ok(bytes, i + total_len)
    {
        return false;
    }
    let sep = bytes[i + groups[0]];
    if !matches!(sep, b'-' | b' ') {
        return false;
    }
    let mut digits = [0u8; 16];
    let mut dlen = 0usize;
    let mut pos = i;
    for (idx, &g) in groups.iter().enumerate() {
        if idx > 0 {
            if bytes[pos] != sep {
                return false;
            }
            pos += 1;
        }
        let chunk = &bytes[pos..pos + g];
        if !all_digits(chunk) {
            return false;
        }
        for &b in chunk {
            digits[dlen] = b - b'0';
            dlen += 1;
        }
        pos += g;
    }
    valid_card_digits(&digits[..dlen])
}

fn has_card_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    // Pattern A: grouped card formats (4-4-4-4, 4-6-5, 4-4-4-3, 4-6-4) with `-` or space.
    for i in 0..bytes.len() {
        if !bytes[i].is_ascii_digit() {
            continue;
        }
        if match_grouped_card_at(bytes, i, &[4, 4, 4, 4])
            || match_grouped_card_at(bytes, i, &[4, 6, 5])
            || match_grouped_card_at(bytes, i, &[4, 4, 4, 3])
            || match_grouped_card_at(bytes, i, &[4, 6, 4])
        {
            return true;
        }
    }
    // Pattern B: compact 14..=16 digits immediately after a card keyword.
    const CARD_KEYWORDS: [&str; 6] = [
        "신용카드",
        "체크카드",
        "법인카드",
        "카드번호",
        "카드",
        "card",
    ];
    let lower = text.to_lowercase();
    let lbytes = lower.as_bytes();
    for &kw in &CARD_KEYWORDS {
        let ascii_kw = kw.is_ascii();
        for (at, _) in lower.match_indices(kw) {
            if ascii_kw && at > 0 && lbytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let rest = strip_kr_connectors(&lower[at + kw.len()..], true, true);
            let rb = rest.as_bytes();
            let n = rb.iter().take_while(|b| b.is_ascii_digit()).count();
            if (14..=16).contains(&n) && right_boundary_ok(rb, n) {
                let mut digits = [0u8; 16];
                for j in 0..n {
                    digits[j] = rb[j] - b'0';
                }
                if valid_card_digits(&digits[..n]) {
                    return true;
                }
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// 4. Korean Mobile Phone Number (휴대전화 번호)
// ---------------------------------------------------------------------------

fn is_mobile_prefix_3(b: &[u8]) -> bool {
    b.len() >= 3
        && b[0] == b'0'
        && b[1] == b'1'
        && matches!(b[2], b'0' | b'1' | b'6' | b'7' | b'8' | b'9')
}

fn has_mobile_phone(text: &str) -> bool {
    let bytes = text.as_bytes();
    for i in 0..bytes.len() {
        if !phone_left_ok(bytes, i) {
            continue;
        }
        // Pattern A: domestic separated `010-XXXX-XXXX` / `01[16789]-XXX(X)-XXXX` (`-`, `.`, ` `).
        if i + 12 <= bytes.len() && is_mobile_prefix_3(&bytes[i..i + 3]) {
            let sep = bytes[i + 3];
            if matches!(sep, b'-' | b'.' | b' ') {
                let is_010 = bytes[i + 2] == b'0';
                // 4-4 form (010 and 01x)
                if i + 13 <= bytes.len()
                    && all_digits(&bytes[i + 4..i + 8])
                    && bytes[i + 8] == sep
                    && all_digits(&bytes[i + 9..i + 13])
                    && phone_right_ok(bytes, i + 13)
                {
                    return true;
                }
                // 3-4 form (011/016/017/018/019 only)
                if !is_010
                    && all_digits(&bytes[i + 4..i + 7])
                    && bytes[i + 7] == sep
                    && all_digits(&bytes[i + 8..i + 12])
                    && phone_right_ok(bytes, i + 12)
                {
                    return true;
                }
            }
        }
        // Pattern B: international `+82[- ]0?10[- ]XXXX[- ]XXXX` / `+82[- ]0?1[16789][- ]XXX(X)[- ]XXXX`.
        if bytes[i..].starts_with(b"+82") && i + 14 <= bytes.len() {
            let mut pos = i + 3;
            if matches!(bytes[pos], b'-' | b' ') {
                pos += 1;
                if bytes.get(pos) == Some(&b'0') {
                    pos += 1;
                }
                if pos + 2 < bytes.len()
                    && bytes[pos] == b'1'
                    && matches!(bytes[pos + 1], b'0' | b'1' | b'6' | b'7' | b'8' | b'9')
                {
                    let is_10 = bytes[pos + 1] == b'0';
                    pos += 2;
                    if bytes.get(pos).is_some_and(|&b| matches!(b, b'-' | b' ')) {
                        pos += 1;
                        if pos + 9 <= bytes.len()
                            && all_digits(&bytes[pos..pos + 4])
                            && matches!(bytes[pos + 4], b'-' | b' ')
                            && all_digits(&bytes[pos + 5..pos + 9])
                            && phone_right_ok(bytes, pos + 9)
                        {
                            return true;
                        }
                        if !is_10
                            && pos + 8 <= bytes.len()
                            && all_digits(&bytes[pos..pos + 3])
                            && matches!(bytes[pos + 3], b'-' | b' ')
                            && all_digits(&bytes[pos + 4..pos + 8])
                            && phone_right_ok(bytes, pos + 8)
                        {
                            return true;
                        }
                    }
                }
            }
        }
    }
    // Pattern C: compact unseparated 10..=11 digits after a phone keyword.
    const PHONE_KEYWORDS: [&str; 12] = [
        "휴대전화",
        "휴대폰",
        "핸드폰",
        "전화번호",
        "연락처",
        "폰번호",
        "모바일",
        "전화",
        "phone",
        "mobile",
        "tel",
        "hp",
    ];
    let lower = text.to_lowercase();
    let lbytes = lower.as_bytes();
    for &kw in &PHONE_KEYWORDS {
        let ascii_kw = kw.is_ascii();
        for (at, _) in lower.match_indices(kw) {
            if ascii_kw && at > 0 && lbytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let rest = strip_kr_connectors(&lower[at + kw.len()..], false, true);
            let rb = rest.as_bytes();
            let n = rb.iter().take_while(|b| b.is_ascii_digit()).count();
            if n >= 10 && is_mobile_prefix_3(rb) {
                let is_010 = rb[2] == b'0';
                let len_ok = if is_010 { n == 11 } else { n == 10 || n == 11 };
                if len_ok && phone_right_ok(rb, n) {
                    return true;
                }
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// 5. Korean Bank Account Number (계좌 번호 꼴)
// ---------------------------------------------------------------------------

const ACCOUNT_STRONG_KR: [&str; 18] = [
    "계좌",
    "통장",
    "예금주",
    "은행",
    "카카오뱅크",
    "카뱅",
    "토스뱅크",
    "케이뱅크",
    "새마을금고",
    "신한",
    "농협",
    "수협",
    "신협",
    "우체국",
    "kb국민",
    "ibk기업",
    "nh농협",
    "sc제일",
];

const ACCOUNT_TRANSFER_KR: [&str; 3] = ["입금", "송금", "이체"];

const ACCOUNT_STRONG_EN: [&str; 6] = [
    "bank account",
    "account number",
    "account num",
    "account no.",
    "account no",
    "acct",
];

const ACCOUNT_SHORT_BANK_KR: [&str; 5] = ["국민", "우리", "하나", "기업", "토스"];

const CARD_EXCLUDED_BANKS: [&str; 5] = ["신한", "농협", "kb국민", "ibk기업", "nh농협"];

fn contains_account_keyword(slice: &str, include_transfer: bool) -> bool {
    for &kw in &ACCOUNT_STRONG_KR {
        for (at, _) in slice.match_indices(kw) {
            let after = &slice[at + kw.len()..];
            if CARD_EXCLUDED_BANKS.contains(&kw) && after.starts_with("카드") {
                continue;
            }
            return true;
        }
    }
    if include_transfer && ACCOUNT_TRANSFER_KR.iter().any(|&kw| slice.contains(kw)) {
        return true;
    }
    let bytes = slice.as_bytes();
    for &kw in &ACCOUNT_STRONG_EN {
        for (at, _) in slice.match_indices(kw) {
            if at > 0 && bytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let after_idx = at + kw.len();
            if after_idx < bytes.len() && bytes[after_idx].is_ascii_alphanumeric() {
                continue;
            }
            return true;
        }
    }
    false
}

/// Take up to `max_chars` characters immediately before `byte_idx` that contain no digit or newline.
fn preceding_window(s: &str, byte_idx: usize, max_chars: usize) -> &str {
    let prefix = &s[..byte_idx];
    let mut start = byte_idx;
    for (count, (idx, ch)) in prefix.char_indices().rev().enumerate() {
        if ch == '\n' || ch.is_ascii_digit() || count >= max_chars {
            break;
        }
        start = idx;
    }
    &s[start..byte_idx]
}

/// Take up to `max_chars` characters immediately after `byte_idx` that contain no digit or newline.
fn following_window(s: &str, byte_idx: usize, max_chars: usize) -> &str {
    let suffix = &s[byte_idx..];
    let mut end = byte_idx;
    for (count, (idx, ch)) in suffix.char_indices().enumerate() {
        if ch == '\n' || ch.is_ascii_digit() || count >= max_chars {
            break;
        }
        end = byte_idx + idx + ch.len_utf8();
    }
    &s[byte_idx..end]
}

fn is_hyphenated_account_span(span: &[u8]) -> Option<usize> {
    let mut groups = [0usize; 5];
    let mut gcount = 0usize;
    let mut cur = 0usize;
    for &b in span {
        if b.is_ascii_digit() {
            cur += 1;
        } else if b == b'-' {
            if cur == 0 || gcount >= 4 {
                return None;
            }
            groups[gcount] = cur;
            gcount += 1;
            cur = 0;
        } else {
            return None;
        }
    }
    if cur == 0 || gcount >= 4 {
        return None;
    }
    groups[gcount] = cur;
    gcount += 1;
    let total: usize = groups[..gcount].iter().sum();
    if !(10..=14).contains(&total) {
        return None;
    }
    if span.len() >= 4 && is_mobile_prefix_3(span) && span[3] == b'-' {
        return None;
    }
    let shape_ok = match gcount {
        2 => (3..=6).contains(&groups[0]) && (5..=8).contains(&groups[1]),
        3 => {
            (2..=6).contains(&groups[0])
                && (2..=6).contains(&groups[1])
                && (2..=7).contains(&groups[2])
        }
        4 => {
            (2..=6).contains(&groups[0])
                && (2..=6).contains(&groups[1])
                && (2..=7).contains(&groups[2])
                && (1..=4).contains(&groups[3])
        }
        _ => false,
    };
    shape_ok.then_some(gcount)
}

fn has_account_number(text: &str) -> bool {
    let lower = text.to_lowercase();
    let bytes = lower.as_bytes();

    // Scan hyphenated candidates (`10..=14` total digits across 2..=4 groups).
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() || !left_boundary_ok(bytes, i) {
            i += 1;
            continue;
        }
        let mut end = i;
        while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'-') {
            end += 1;
        }
        if end > i
            && bytes[end - 1].is_ascii_digit()
            && right_boundary_ok(bytes, end)
            && bytes[i..end].contains(&b'-')
        {
            if let Some(gcount) = is_hyphenated_account_span(&bytes[i..end]) {
                if gcount >= 3 {
                    let before = preceding_window(&lower, i, 24);
                    let after = following_window(&lower, end, 20);
                    if contains_account_keyword(before, true)
                        || contains_account_keyword(after, true)
                    {
                        return true;
                    }
                    // Short bank name immediately before hyphenated 3..4-group account.
                    let before_trimmed = lower[..i].trim_end_matches([' ', '\t', ':', '=']);
                    if before_trimmed.len() < i
                        && ACCOUNT_SHORT_BANK_KR
                            .iter()
                            .any(|&bank| before_trimmed.ends_with(bank))
                    {
                        return true;
                    }
                } else {
                    // 2-group hyphenated account requires an explicit bank/account keyword before it.
                    let before = preceding_window(&lower, i, 16);
                    if contains_account_keyword(before, false) {
                        return true;
                    }
                }
            }
        }
        i = end.max(i + 1);
    }

    // Compact unseparated 10..=14 digits immediately after a strong bank/account keyword.
    for &kw in ACCOUNT_STRONG_KR.iter().chain(ACCOUNT_STRONG_EN.iter()) {
        let ascii_kw = kw.is_ascii();
        for (at, _) in lower.match_indices(kw) {
            if ascii_kw && at > 0 && bytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let after_kw = &lower[at + kw.len()..];
            if CARD_EXCLUDED_BANKS.contains(&kw) && after_kw.starts_with("카드") {
                continue;
            }
            if ascii_kw
                && after_kw
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
            {
                continue;
            }
            let rest = strip_kr_connectors(after_kw, true, true);
            let rb = rest.as_bytes();
            let n = rb.iter().take_while(|b| b.is_ascii_digit()).count();
            if (10..=14).contains(&n) && right_boundary_ok(rb, n) {
                // Keep mobile phone numbers out of the account detector.
                if (n == 10 || n == 11) && is_mobile_prefix_3(rb) {
                    continue;
                }
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load_fixture() -> serde_json::Value {
        serde_json::from_str(include_str!("../tests/fixtures/memory_secret_shapes.json"))
            .expect("fixture json")
    }

    fn join_parts(parts: &serde_json::Value) -> String {
        parts
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect()
    }

    #[test]
    fn shared_fixture_covers_five_pii_kinds_with_five_positives_each_and_twenty_negatives() {
        let shapes = load_fixture();
        let pii_pos = shapes["pii_positives"].as_object().expect("pii_positives");
        let expected_kinds = [
            "rrn",
            "frn",
            "card_number",
            "mobile_phone",
            "account_number",
        ];
        assert_eq!(pii_pos.len(), expected_kinds.len());
        for kind_key in expected_kinds {
            let expected_kind = SensitiveKind::from_fixture_key(kind_key).unwrap();
            let list = pii_pos[kind_key].as_array().expect("kind array");
            assert!(
                list.len() >= 5,
                "kind {kind_key} must have at least 5 positives, got {}",
                list.len()
            );
            for parts in list {
                let text = join_parts(parts);
                assert_eq!(
                    detect_sensitive_shape(&text),
                    Some(expected_kind),
                    "expected {kind_key} for sample"
                );
                assert!(looks_like_secret(&text));
            }
        }

        let pii_neg = shapes["pii_negatives"].as_array().expect("pii_negatives");
        assert!(
            pii_neg.len() >= 20,
            "pii_negatives must have at least 20 lookalikes, got {}",
            pii_neg.len()
        );
        for item in pii_neg {
            let text = item.as_str().unwrap();
            assert_eq!(
                detect_sensitive_shape(text),
                None,
                "false positive on negative sample: {text}"
            );
        }
    }

    #[test]
    fn disabling_one_pii_kind_fails_only_that_kinds_positives() {
        // Mirrors Acceptance #6: without kind K's detector, all 5 positives of kind K are missed.
        let shapes = load_fixture();
        let pii_pos = shapes["pii_positives"].as_object().unwrap();
        let detect_without = |text: &str, disabled: SensitiveKind| -> Option<SensitiveKind> {
            if has_credential(text) {
                return Some(SensitiveKind::Credential);
            }
            if disabled != SensitiveKind::Rrn && has_rrn(text) {
                return Some(SensitiveKind::Rrn);
            }
            if disabled != SensitiveKind::Frn && has_frn(text) {
                return Some(SensitiveKind::Frn);
            }
            if disabled != SensitiveKind::CardNumber && has_card_number(text) {
                return Some(SensitiveKind::CardNumber);
            }
            if disabled != SensitiveKind::MobilePhone && has_mobile_phone(text) {
                return Some(SensitiveKind::MobilePhone);
            }
            if disabled != SensitiveKind::AccountNumber && has_account_number(text) {
                return Some(SensitiveKind::AccountNumber);
            }
            None
        };
        for kind_key in [
            "rrn",
            "frn",
            "card_number",
            "mobile_phone",
            "account_number",
        ] {
            let disabled = SensitiveKind::from_fixture_key(kind_key).unwrap();
            for (other_key, list) in pii_pos {
                let expected = SensitiveKind::from_fixture_key(other_key).unwrap();
                for parts in list.as_array().unwrap() {
                    let text = join_parts(parts);
                    let got = detect_without(&text, disabled);
                    if expected == disabled {
                        assert_eq!(
                            got, None,
                            "with {kind_key} disabled, its positive must be missed"
                        );
                    } else {
                        assert_eq!(
                            got,
                            Some(expected),
                            "disabling {kind_key} must not affect {other_key}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn sensitive_kind_debug_and_as_str_never_carry_matched_values() {
        let shapes = load_fixture();
        for (kind_key, list) in shapes["pii_positives"].as_object().unwrap() {
            for parts in list.as_array().unwrap() {
                let text = join_parts(parts);
                let kind = detect_sensitive_shape(&text).expect("must match");
                assert_eq!(kind.as_str(), kind_key);
                let rendered = format!("{kind:?} {}", kind.as_str());
                // None of the numeric fragments from the sample may appear in the diagnostic label.
                for part in parts.as_array().unwrap() {
                    let p = part.as_str().unwrap();
                    if p.chars().filter(char::is_ascii_digit).count() >= 4 {
                        assert!(
                            !rendered.contains(p),
                            "kind diagnostic must never contain matched digits"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn extra_edge_cases_for_mobile_card_and_dates() {
        // Legacy 011 3-4 format
        assert_eq!(
            detect_sensitive_shape("옛 번호 011-234-5678"),
            Some(SensitiveKind::MobilePhone)
        );
        // Diners 14-digit card (3600-123456-7895)
        assert_eq!(
            detect_sensitive_shape("다이너스 3600-123456-7895 결제"),
            Some(SensitiveKind::CardNumber)
        );
        // 1900 is NOT a leap year: 000229-1... must fail date validation even with right checksum
        // sum(0,0,0,2,2,9,1,0,0,0,0,1 * w) = 2*5 + 2*6 + 9*7 + 1*8 + 1*5 = 10+12+63+8+5 = 98; 98%11=10; (11-10)%10=1
        assert_eq!(detect_sensitive_shape("000229-1000011"), None);
        // NH 4-part account number
        assert_eq!(
            detect_sensitive_shape("농협 302-1234-5678-91"),
            Some(SensitiveKind::AccountNumber)
        );
        // Bank card keyword must not falsely classify an invalid-Luhn card as an account
        assert_eq!(detect_sensitive_shape("신한카드 4532-0151-1283-0367"), None);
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
                assert_eq!(
                    detect_sensitive_shape(&text),
                    Some(SensitiveKind::Credential),
                    "{text}"
                );
            }
        }
    }
}
