//! Offline security and contract gates for #6714 (Slack/Discord outbound
//! formats + AEAD-sealed webhook URLs).

use std::io;
use std::sync::{Arc, Mutex};

use momo_webhook::{
    masked_subscription_url, open_subscription_url, seal_subscription_url,
    validated_url_for_format, DeliveryTarget, OutboundUrlError, SubscriptionFormat,
    SubscriptionUrlError,
};
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

#[derive(Clone, Default)]
struct SharedLogBuffer(Arc<Mutex<Vec<u8>>>);

struct BufferWriter(Arc<Mutex<Vec<u8>>>);

impl io::Write for BufferWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for SharedLogBuffer {
    type Writer = BufferWriter;

    fn make_writer(&'a self) -> Self::Writer {
        BufferWriter(Arc::clone(&self.0))
    }
}

fn non_comment_toml_lines(source: &str) -> String {
    source
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
}

fn non_comment_rust_lines(source: &str) -> String {
    source
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// AC-4: Payload formatting is a pure function inside `momo-webhook-sender`,
/// and neither `momo-webhook` nor `momo-server`'s event-subscription route
/// builds outbound HTTP requests.
#[test]
fn formatting_lives_in_sender_as_pure_function_and_api_never_dials_webhooks() {
    let webhook_cargo = include_str!("../../../../crates/momo-webhook/Cargo.toml");
    let deps_only = non_comment_toml_lines(
        webhook_cargo
            .split("[dev-dependencies]")
            .next()
            .unwrap_or(webhook_cargo),
    );
    assert!(
        !deps_only.contains("reqwest"),
        "momo-webhook must never depend on reqwest (keeps momo-server unable to dial webhook URLs)"
    );

    let api_route = non_comment_rust_lines(include_str!("../../src/routes/event_subscriptions.rs"));
    assert!(
        !api_route.contains("reqwest"),
        "event_subscriptions route must never issue HTTP requests to webhook URLs"
    );
    assert!(
        !api_route.contains("format_delivery_body"),
        "payload format conversion must live in momo-webhook-sender, not momo-server"
    );
    assert!(
        !api_route.contains("deliver_adapter"),
        "momo-server must never call adapter delivery"
    );

    let sender_format =
        non_comment_rust_lines(include_str!("../../../momo-webhook-sender/src/format.rs"));
    assert!(
        sender_format.contains("pub fn format_delivery_body("),
        "momo-webhook-sender/src/format.rs must expose the pure format_delivery_body function"
    );
    for forbidden in ["PgPool", "PgConnection", "reqwest", "sqlx"] {
        assert!(
            !sender_format.contains(forbidden),
            "format.rs must remain a pure function without DB or network I/O (found {forbidden})"
        );
    }

    // Preserve the scripts/verify_webhook_rust.sh red-proof anchor verbatim.
    let sender_lib = include_str!("../../../momo-webhook-sender/src/lib.rs");
    assert!(
        sender_lib.contains("        if let Some(status) = result.delivered_status() {"),
        "scripts/verify_webhook_rust.sh red-proof anchor must remain intact"
    );

    // Every reqwest::Client::builder() in SafeWebhookTransport must disable env
    // proxies so HTTP_PROXY/HTTPS_PROXY cannot bypass resolve_to_addrs IP pinning.
    let sender_delivery =
        non_comment_rust_lines(include_str!("../../../momo-webhook-sender/src/delivery.rs"));
    let builders = sender_delivery
        .matches("reqwest::Client::builder()")
        .count();
    let no_proxies = sender_delivery.matches(".no_proxy()").count();
    assert!(
        builders >= 3 && no_proxies >= builders,
        "every reqwest::Client::builder() in delivery.rs must call .no_proxy() (builders={builders}, no_proxies={no_proxies})"
    );
}

/// AC-2: Host/path grammar and HTTPS/SSRF guards refuse non-official URLs for
/// Slack and Discord while accepting each service's official endpoint shape.
#[test]
fn slack_and_discord_host_and_path_gates_have_positive_and_negative_controls() {
    // Positive controls.
    assert!(validated_url_for_format(
        "https://hooks.slack.com/services/T00000000/B00000000/ValidSlackToken1234",
        SubscriptionFormat::Slack,
        false,
    )
    .is_ok());
    assert!(validated_url_for_format(
        "https://discord.com/api/webhooks/123456789012345678/ValidDiscordToken5678",
        SubscriptionFormat::Discord,
        false,
    )
    .is_ok());
    assert!(validated_url_for_format(
        "https://discord.com/api/v10/webhooks/123456789012345678/ValidDiscordToken5678",
        SubscriptionFormat::Discord,
        false,
    )
    .is_ok());

    // Negative controls: wrong hosts, legacy discordapp.com, GovSlack, HTTP, private IPs.
    assert_eq!(
        validated_url_for_format(
            "https://attacker.example/services/T00000000/B00000000/ValidSlackToken1234",
            SubscriptionFormat::Slack,
            true,
        ),
        Err(SubscriptionUrlError::InvalidSlackDestination)
    );
    assert_eq!(
        validated_url_for_format(
            "https://hooks.slack-gov.com/services/T00000000/B00000000/ValidSlackToken1234",
            SubscriptionFormat::Slack,
            true,
        ),
        Err(SubscriptionUrlError::InvalidSlackDestination)
    );
    assert_eq!(
        validated_url_for_format(
            "https://discordapp.com/api/webhooks/123456789012345678/ValidDiscordToken5678",
            SubscriptionFormat::Discord,
            true,
        ),
        Err(SubscriptionUrlError::InvalidDiscordDestination)
    );
    assert_eq!(
        validated_url_for_format(
            "http://hooks.slack.com/services/T00000000/B00000000/ValidSlackToken1234",
            SubscriptionFormat::Slack,
            true,
        ),
        Err(SubscriptionUrlError::Url(OutboundUrlError::InsecureHttp))
    );
    assert_eq!(
        validated_url_for_format(
            "https://169.254.169.254/api/webhooks/123456789012345678/ValidDiscordToken5678",
            SubscriptionFormat::Discord,
            false,
        ),
        Err(SubscriptionUrlError::Url(OutboundUrlError::PrivateAddress))
    );
}

/// AC-3: Marker test across AEAD ciphertext, masked display values, Debug
/// formatting, and captured tracing logs — raw URL secret never appears.
#[test]
fn sealed_url_marker_never_appears_in_ciphertext_mask_debug_or_tracing_logs() {
    let ws = Uuid::from_u128(0x6714);
    let slack_marker = "SLK_GATE_MARKER_9876";
    let discord_marker = "DSC_GATE_MARKER_5432";
    let slack_raw = format!("https://hooks.slack.com/services/T55555555/B44444444/{slack_marker}");
    let discord_raw =
        format!("https://discord.com/api/webhooks/555666777888999000/{discord_marker}");

    let slack_url =
        validated_url_for_format(&slack_raw, SubscriptionFormat::Slack, false).expect("slack url");
    let discord_url = validated_url_for_format(&discord_raw, SubscriptionFormat::Discord, false)
        .expect("discord url");

    let slack_sealed = seal_subscription_url(
        &slack_url.absolute,
        "gate-master",
        ws,
        SubscriptionFormat::Slack,
    )
    .expect("seal slack");
    let discord_sealed = seal_subscription_url(
        &discord_url.absolute,
        "gate-master",
        ws,
        SubscriptionFormat::Discord,
    )
    .expect("seal discord");

    assert_eq!(
        open_subscription_url(&slack_sealed, "gate-master", ws, SubscriptionFormat::Slack).unwrap(),
        slack_raw
    );
    assert_eq!(
        open_subscription_url(
            &discord_sealed,
            "gate-master",
            ws,
            SubscriptionFormat::Discord
        )
        .unwrap(),
        discord_raw
    );

    let slack_masked = masked_subscription_url(&slack_url);
    let discord_masked = masked_subscription_url(&discord_url);
    assert_eq!(slack_masked, "hooks.slack.com/••••9876");
    assert_eq!(discord_masked, "discord.com/••••5432");

    let target = DeliveryTarget {
        id: Uuid::from_u128(1),
        workspace_id: ws,
        format: SubscriptionFormat::Slack,
        channel_scoped: false,
        url: None,
        url_sealed: Some(slack_sealed.clone()),
        url_masked: Some(slack_masked.clone()),
        secret_ref: None,
        enabled: true,
    };

    // Capture tracing logs while emitting structured fields matching sender logs.
    let buf = SharedLogBuffer::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(buf.clone())
        .with_ansi(false)
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        tracing::info!(
            target_debug = ?target,
            destination = slack_masked.as_str(),
            discord_destination = discord_masked.as_str(),
            "gate log probe"
        );
    });

    let logs = String::from_utf8(buf.0.lock().unwrap().clone()).expect("utf8 logs");
    assert!(logs.contains("hooks.slack.com/••••9876"), "{logs}");
    assert!(logs.contains("discord.com/••••5432"), "{logs}");

    for forbidden in [
        "SLK_GATE_MARKER",
        "T55555555",
        "B44444444",
        "DSC_GATE_MARKER",
        "555666777888999000",
    ] {
        assert!(!logs.contains(forbidden), "log leaked {forbidden}: {logs}");
        assert!(
            !String::from_utf8_lossy(&slack_sealed).contains(forbidden),
            "slack ciphertext leaked {forbidden}"
        );
        assert!(
            !String::from_utf8_lossy(&discord_sealed).contains(forbidden),
            "discord ciphertext leaked {forbidden}"
        );
    }
}

/// OpenAPI schema check: the event-subscription schemas document format,
/// urlMasked, every disabledReason word the server writes (#6951 adds
/// consecutive_failures), and conditional signing fields.
#[test]
fn openapi_documents_event_subscription_formats_and_gone_reason() {
    let spec = include_str!("../../../../../docs/api/openapi.yaml");
    assert!(spec.contains("EventSubscriptionFormat:"));
    assert!(spec.contains("enum: [oort, slack, discord]"));
    assert!(spec.contains("urlMasked:"));
    assert!(spec.contains(
        "enum: [disabled_by_admin, server_5xx_threshold, destination_gone, consecutive_failures]"
    ));
}
