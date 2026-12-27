use super::*;
use crate::outbound::OutboundUrlError;
use std::sync::atomic::{AtomicUsize, Ordering};

fn allow(hosts: &[&str]) -> Vec<String> {
    hosts.iter().map(|host| host.to_string()).collect()
}

/// EV-T1 ② · EV-T10: the closed address rules, each one a separate refusal.
#[test]
fn ev_t10_callback_address_rules_refuse_each_shape() {
    let list = allow(&["receiver.example.com"]);
    assert!(vet_callback_url("https://receiver.example.com/hooks/1", &list).is_ok());
    assert!(vet_callback_url("https://receiver.example.com:443/hooks/1", &list).is_ok());
    assert!(vet_callback_url("HTTPS://Receiver.Example.com/x", &list).is_ok());
    let cases: &[(&str, CallbackRefusal)] = &[
        ("http://receiver.example.com/x", CallbackRefusal::NotHttps),
        ("https://receiver.example.com:8443/x", CallbackRefusal::Port),
        (
            "https://user@receiver.example.com/x",
            CallbackRefusal::UserInfo,
        ),
        (
            "https://user:pw@receiver.example.com/x",
            CallbackRefusal::UserInfo,
        ),
        ("https://93.184.216.34/x", CallbackRefusal::IpLiteral),
        ("https://[2606:2800:220:1::]/x", CallbackRefusal::IpLiteral),
        ("https://2130706433/x", CallbackRefusal::IpLiteral),
        ("https://0x7f000001/x", CallbackRefusal::IpLiteral),
        ("https://0177.0.0.1/x", CallbackRefusal::IpLiteral),
        (
            "https://other.example.com/x",
            CallbackRefusal::NotAllowlisted,
        ),
        (
            "https://evil.receiver.example.com/x",
            CallbackRefusal::NotAllowlisted,
        ),
        (
            "https://receiver.example.com.evil.test/x",
            CallbackRefusal::NotAllowlisted,
        ),
        ("ftp://receiver.example.com/x", CallbackRefusal::NotHttps),
        ("receiver.example.com/x", CallbackRefusal::Malformed),
        (
            " https://receiver.example.com/x",
            CallbackRefusal::Malformed,
        ),
    ];
    for (raw, expected) in cases {
        assert_eq!(vet_callback_url(raw, &list).err(), Some(*expected), "{raw}");
    }
    let long = format!(
        "https://receiver.example.com/{}",
        "a".repeat(MAX_CALLBACK_URL_BYTES)
    );
    assert_eq!(
        vet_callback_url(&long, &list).err(),
        Some(CallbackRefusal::Malformed)
    );
}

/// EV2 ②: an empty allowlist (the first value) admits nothing.
#[test]
fn ev_t1_an_empty_allowlist_admits_no_host() {
    assert_eq!(
        vet_callback_url("https://receiver.example.com/x", &[]).err(),
        Some(CallbackRefusal::NotAllowlisted)
    );
    assert!(parse_allowed_hosts("").is_empty());
}

#[test]
fn the_allowlist_keeps_plain_names_only() {
    let parsed = parse_allowed_hosts(
        "Receiver.Example.com., 10.0.0.1, [::1], host:443, *.example.com, user@x.com, a/b, ok.example.org",
    );
    assert_eq!(parsed, allow(&["ok.example.org", "receiver.example.com"]));
}

struct Table {
    answers: Vec<Vec<IpAddr>>,
    calls: AtomicUsize,
}

impl HostResolver for Table {
    async fn resolve(&self, _authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.answers[call.min(self.answers.len() - 1)].clone())
    }
}

fn table(answers: &[&[&str]]) -> Table {
    Table {
        answers: answers
            .iter()
            .map(|set| set.iter().map(|ip| ip.parse().unwrap()).collect())
            .collect(),
        calls: AtomicUsize::new(0),
    }
}

/// EV-T10: any non-public answer refuses the whole name.
#[tokio::test]
async fn ev_t10_a_name_with_any_private_answer_is_refused() {
    let list = allow(&["receiver.example.com"]);
    for answers in [
        &["127.0.0.1"][..],
        &["10.0.0.7"][..],
        &["169.254.169.254"][..],
        &["93.184.216.34", "192.168.1.1"][..],
        &["::1"][..],
        &["fe80::1"][..],
    ] {
        let resolver = table(&[answers]);
        assert_eq!(
            vet_and_pin("https://receiver.example.com/x", &list, &resolver)
                .await
                .err(),
            Some(CallbackRefusal::PrivateAddress),
            "{answers:?}"
        );
    }
}

/// EV-T10 pin: the checked address is returned and the name is resolved exactly
/// once; a resolver that would answer loopback the second time is never asked.
#[tokio::test]
async fn ev_t10_the_connection_is_pinned_to_the_checked_address() {
    let list = allow(&["receiver.example.com"]);
    let resolver = table(&[&["93.184.216.34"], &["127.0.0.1"]]);
    let (url, pinned) = vet_and_pin("https://receiver.example.com/x", &list, &resolver)
        .await
        .expect("public answer passes");
    assert_eq!(pinned, "93.184.216.34:443".parse().unwrap());
    assert_eq!(url.host, "receiver.example.com");
    assert_eq!(resolver.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn the_signing_secret_must_be_whsec_base64_of_24_to_64_bytes() {
    let key = |len: usize| format!("{SECRET_PREFIX}{}", STANDARD.encode(vec![7u8; len]));
    assert_eq!(parse_signing_secret(&key(24)).unwrap().len(), 24);
    assert_eq!(parse_signing_secret(&key(64)).unwrap().len(), 64);
    for bad in [
        key(23),
        key(65),
        STANDARD.encode(vec![7u8; 32]),
        format!("{SECRET_PREFIX}not base64!"),
        "x".repeat(MAX_SECRET_CHARS + 1),
    ] {
        assert_eq!(
            parse_signing_secret(&bad),
            Err(SecretRefusal::Shape),
            "{bad}"
        );
    }
}

/// EV2 ⑤: `v1,` + base64 HMAC-SHA256 over `id.timestamp.body`, verified the
/// way a receiver would (independent HMAC over the same three parts).
#[test]
fn ev_t1_the_signature_is_the_standard_webhooks_v1_construction() {
    let key = vec![42u8; 32];
    let body = event_body("evt_1", Utc::now());
    let signature = standard_webhook_signature(&key, "evt_1", 1_700_000_000, &body);
    let encoded = signature.strip_prefix("v1,").expect("v1 prefix");
    let mut mac = <HmacSha256 as Mac>::new_from_slice(&key).unwrap();
    mac.update(b"evt_1.1700000000.");
    mac.update(&body);
    mac.verify_slice(&STANDARD.decode(encoded).unwrap())
        .expect("a receiver verifying id.timestamp.body accepts it");
    // A fresh timestamp (a retry) gives a different signature over the same id.
    assert_ne!(
        signature,
        standard_webhook_signature(&key, "evt_1", 1_700_000_001, &body)
    );
}

/// EV-T2: the body is the fixed shape and `data` is empty.
#[test]
fn ev_t2_the_body_has_the_fixed_key_set_and_empty_data() {
    let body = event_body(&new_event_id(), Utc::now());
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let object = value.as_object().unwrap();
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["cursor", "data", "eventId", "name", "timestamp"]);
    assert_eq!(object["data"], serde_json::json!({}));
    assert_eq!(object["name"], EVENT_NAME);
    assert!(object["cursor"].is_null());
}

/// EV-T3: event ids are random — two ids for the same input differ, and none carries
/// a message, inbox, workspace or connection id (whole, hashed or as a prefix).
#[test]
fn ev_t3_ids_are_not_derived_from_other_ids() {
    let ids: Vec<String> = (0..64).map(|_| new_event_id()).collect();
    let mut unique = ids.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), ids.len(), "every id is fresh");
    let message = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let simple = message.simple().to_string();
    let digest = crate::crypto::sha256_hex(message.to_string().as_bytes());
    for id in &ids {
        let tail = &id[4..];
        assert_eq!(tail.len(), 32);
        assert_ne!(tail, simple);
        assert!(!digest.starts_with(tail) && !digest.contains(tail));
    }
}

/// EV-T3 (EV2 ③, ADR-0162 증보 21 DP6): a subscription id is one value for one connection and one
/// address under one server key, another as soon as any of them is another, and says none of them:
/// whoever holds an id and guesses the connection and the address right cannot see that they did.
/// RED: leaving an input out of the derivation, or deriving without the key.
#[test]
fn ev_t3_a_subscription_id_is_one_keyed_value_for_a_connection_and_an_address() {
    let (ws, conn) = (Uuid::from_u128(0x1111), Uuid::from_u128(0x2222));
    let url = "https://receiver.example.com/oort/events";
    let id = subscription_id_for("the server's key", ws, conn, url);
    assert_eq!(id, subscription_id_for("the server's key", ws, conn, url));
    // The shape the table asks for.
    let tail = id.strip_prefix("sub_").expect("prefix");
    assert_eq!(tail.len(), 32);
    assert!(tail
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));

    let others = [
        subscription_id_for("another key", ws, conn, url),
        subscription_id_for("the server's key", conn, conn, url),
        subscription_id_for("the server's key", ws, ws, url),
        subscription_id_for("the server's key", conn, ws, url),
        subscription_id_for("the server's key", ws, conn, &format!("{url}/")),
        subscription_id_for("", ws, conn, url),
    ];
    for (n, other) in others.iter().enumerate() {
        assert_ne!(&id, other, "{n}");
    }

    // What a holder of the id can compute: a digest of the same inputs without the key.
    let mut unkeyed = b"momo.agent_port.event_subscription_id.v1\n".to_vec();
    unkeyed.extend_from_slice(ws.as_bytes());
    unkeyed.extend_from_slice(conn.as_bytes());
    unkeyed.extend_from_slice(url.as_bytes());
    for guess in [
        crate::crypto::sha256_hex(&unkeyed),
        crate::crypto::sha256_hex(url.as_bytes()),
        crate::crypto::sha256_hex(conn.to_string().as_bytes()),
        conn.simple().to_string(),
        ws.simple().to_string(),
    ] {
        assert!(!guess.contains(tail), "{guess}");
    }
}

/// EV-T15 (EV4): a shorter wish is granted shorter; a longer one, and none at all, get this
/// server's own lifetime; one below the floor gets the floor. On the floor, a host that refreshes
/// halfway through, with a new secret each time, stays under the hourly verification cap (the lower
/// of the two), so the subscription can be kept alive.
#[test]
fn ev_t15_a_requested_lifetime_is_cut_to_the_two_bounds() {
    const HOUR: i64 = 60 * 60;
    for (asked, granted) in [
        (None, SUBSCRIPTION_TTL_SECONDS),
        (Some(3_600_000), HOUR),
        // Never longer than the wish: a part of a second is dropped.
        (Some(3_600_999), HOUR),
        (Some(1_800_000), SUBSCRIPTION_TTL_FLOOR_SECONDS),
        (Some(1_799_999), SUBSCRIPTION_TTL_FLOOR_SECONDS),
        (Some(1), SUBSCRIPTION_TTL_FLOOR_SECONDS),
        (Some(86_400_000), SUBSCRIPTION_TTL_SECONDS),
        (Some(86_401_000), SUBSCRIPTION_TTL_SECONDS),
        (Some(u64::MAX), SUBSCRIPTION_TTL_SECONDS),
    ] {
        assert_eq!(granted_ttl_seconds(asked), granted, "{asked:?}");
    }
    const { assert!(HOUR / (SUBSCRIPTION_TTL_FLOOR_SECONDS / 2) < VERIFY_ATTEMPTS_PER_HOUR) };
    const { assert!(VERIFY_ATTEMPTS_PER_HOUR < SUBSCRIBE_ATTEMPTS_PER_HOUR) };
}

#[test]
fn ev_t4_the_verification_echo_must_match_exactly() {
    let challenge = new_challenge();
    let ok = serde_json::to_vec(&serde_json::json!({ "challenge": challenge })).unwrap();
    assert!(verification_echo_matches(&ok, &challenge));
    for bad in [
        serde_json::json!({ "challenge": format!("{challenge}x") }),
        serde_json::json!({ "challenge": "" }),
        serde_json::json!({ "other": challenge }),
        serde_json::json!(challenge),
    ] {
        assert!(!verification_echo_matches(
            &serde_json::to_vec(&bad).unwrap(),
            &challenge
        ));
    }
    assert!(!verification_echo_matches(challenge.as_bytes(), &challenge));
    let body: serde_json::Value = serde_json::from_slice(&verification_body(&challenge)).unwrap();
    assert_eq!(
        body,
        serde_json::json!({"type": "verification", "challenge": challenge})
    );
}

fn input() -> SendInput {
    SendInput {
        new_events: false,
        new_wake_event: false,
        new_job_event: false,
        pending_trailing: false,
        window_open: false,
        urgent_gap_open: false,
        sent_last_hour: 0,
        sent_last_day: 0,
    }
}

/// EV-T9: plain messages only → no send; delegated work / run notices → send.
#[test]
fn ev_t9_plain_messages_never_send_and_work_does() {
    let plain = SendInput {
        new_events: true,
        ..input()
    };
    assert_eq!(decide_event_send(plain), SendDecision::AdvanceOnly);
    let plain_in_window = SendInput {
        window_open: true,
        ..plain
    };
    assert_eq!(
        decide_event_send(plain_in_window),
        SendDecision::AdvanceOnly
    );
    let job = SendInput {
        new_events: true,
        new_wake_event: true,
        new_job_event: true,
        ..input()
    };
    assert_eq!(decide_event_send(job), SendDecision::Send);
    let run = SendInput {
        new_events: true,
        new_wake_event: true,
        ..input()
    };
    assert_eq!(decide_event_send(run), SendDecision::Send);
    assert_eq!(
        decide_event_send(SendInput {
            window_open: true,
            ..run
        }),
        SendDecision::MarkTrailing
    );
    assert_eq!(
        decide_event_send(SendInput {
            window_open: true,
            urgent_gap_open: true,
            ..job
        }),
        SendDecision::Defer
    );
    assert_eq!(
        decide_event_send(SendInput {
            window_open: true,
            ..job
        }),
        SendDecision::Send
    );
    assert_eq!(
        decide_event_send(SendInput {
            pending_trailing: true,
            ..input()
        }),
        SendDecision::Send
    );
    assert_eq!(decide_event_send(input()), SendDecision::Idle);
}

/// EV-T1 ④: the hourly and the daily cap each stop a due send.
#[test]
fn ev_t1_the_hourly_and_daily_caps_stop_a_due_send() {
    let job = SendInput {
        new_events: true,
        new_wake_event: true,
        new_job_event: true,
        ..input()
    };
    assert_eq!(
        decide_event_send(SendInput {
            sent_last_hour: SENDS_PER_HOUR - 1,
            ..job
        }),
        SendDecision::Send
    );
    assert_eq!(
        decide_event_send(SendInput {
            sent_last_hour: SENDS_PER_HOUR,
            ..job
        }),
        SendDecision::Capped
    );
    assert_eq!(
        decide_event_send(SendInput {
            sent_last_hour: 0,
            sent_last_day: SENDS_PER_DAY,
            ..job
        }),
        SendDecision::Capped
    );
    let trailing = SendInput {
        pending_trailing: true,
        sent_last_hour: SENDS_PER_HOUR,
        ..input()
    };
    assert_eq!(decide_event_send(trailing), SendDecision::Capped);
}

/// EV-T7: 410 and 413 are never retried; redirects are not followed.
#[test]
fn ev_t7_the_status_table() {
    assert_eq!(classify_event_status(204), EventAttempt::Delivered(204));
    assert_eq!(classify_event_status(410), EventAttempt::Gone);
    assert_eq!(classify_event_status(413), EventAttempt::TooLarge);
    assert!(matches!(classify_event_status(503), EventAttempt::Retry(_)));
    assert!(matches!(classify_event_status(429), EventAttempt::Retry(_)));
    assert!(matches!(
        classify_event_status(307),
        EventAttempt::GiveUp(_)
    ));
    assert!(matches!(
        classify_event_status(404),
        EventAttempt::GiveUp(_)
    ));
}

#[test]
fn the_sealed_secret_opens_to_the_same_key_and_is_not_plaintext() {
    let secret = format!("{SECRET_PREFIX}{}", STANDARD.encode(vec![9u8; 32]));
    let sealed = seal_signing_secret(&secret, "master").unwrap();
    assert!(!sealed.windows(secret.len()).any(|w| w == secret.as_bytes()));
    assert_eq!(
        open_signing_secret(&sealed, "master").unwrap(),
        vec![9u8; 32]
    );
    assert!(open_signing_secret(&sealed, "other").is_err());
}

/// Unsubscribe matches the spelling subscribe stores: an address the shape rules accept in a
/// different spelling normalizes to the same stored string.
#[test]
fn an_accepted_address_normalizes_to_what_subscribe_stores() {
    let list = allow(&["receiver.example.com"]);
    for spelling in [
        "https://receiver.example.com/oort/events",
        "HTTPS://receiver.example.com/oort/events",
    ] {
        let stored = vet_callback_url(spelling, &list)
            .expect("accepted")
            .absolute;
        assert_eq!(normalized_callback_url(spelling), stored, "{spelling}");
    }
    assert_eq!(
        normalized_callback_url("https://receiver.example.com"),
        vet_callback_url("https://receiver.example.com", &list)
            .expect("accepted")
            .absolute
    );
    assert_eq!(normalized_callback_url("not a url"), "not a url");
}
