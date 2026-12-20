//! `momo-webhook-sender` entry point: environment → config → pool → drain loop.
//!
//! The process connects as a BYPASSRLS role (the drain crosses every tenant) and
//! runs until SIGTERM/SIGINT. It holds **one** credential the api does not: the
//! outbound signing master key. It holds no Centrifugo key and cannot publish to
//! the durable rail — the two workers' capabilities are disjoint by construction.

use momo_unfurl::{UnfurlConfig, UnfurlWorker};
use momo_webhook_sender::{
    AlertMonitor, DoorbellWorker, SafeWebhookTransport, SenderConfig, WebhookSender,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let filter = momo_webhook_sender::config::log_filter();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_new(&filter)
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let config = SenderConfig::from_env()?;
    // The shape only. Never the connection string, never the master key —
    // `SenderConfig`'s hand-written `Debug` exists for the same reason.
    tracing::info!(
        claim_batch = config.claim_batch_size,
        max_attempts = config.max_attempts,
        disable_after_5xx = config.disable_after_server_failures,
        allow_development_http = config.allow_development_http,
        "starting momo-webhook-sender"
    );

    let sender = WebhookSender::connect(config.clone()).await?;
    let unfurl_config = UnfurlConfig::from_env();
    tracing::info!(
        unfurl_enabled = unfurl_config.enabled,
        doorbell_enabled = config.doorbell_enabled,
        installation_alert_enabled = config.alert_enabled,
        "momo-webhook-sender companion drains"
    );
    let doorbell_transport =
        SafeWebhookTransport::new(config.allow_development_http, config.doorbell_timeout);
    let doorbell = DoorbellWorker::new(sender.pool().clone(), doorbell_transport, config.clone());
    // ADR-0162 증보 12 (#6767): the event-subscription drain. Idle unless
    // MOMO_AGENT_PORT_EVENTS_ENABLED is exactly `true`.
    let events = momo_webhook_sender::agent_events::EventSignalWorker::new(
        sender.pool().clone(),
        momo_webhook_sender::agent_events::PinnedEventTransport {
            timeout: std::time::Duration::from_secs(
                momo_webhook::agent_events::SEND_TIMEOUT_SECONDS,
            ),
        },
        momo_webhook_sender::agent_events::EventSenderConfig::from_env(&config.signing_master_key),
    );
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = stop_tx.send(true);
    });
    let wait_stop = || {
        let mut rx = stop_rx.clone();
        async move {
            let _ = rx.wait_for(|v| *v).await;
        }
    };
    let mut alerts = AlertMonitor::new(sender.pool().clone(), config.clone());
    let alert_stop = stop_rx.clone();
    let alert_task = tokio::spawn(async move { alerts.run(alert_stop).await });
    if unfurl_config.enabled {
        let unfurl = UnfurlWorker::connect(unfurl_config).await?;
        tokio::select! {
            _ = sender.run(wait_stop()) => {}
            _ = doorbell.run(std::future::pending()) => {}
            _ = events.run(std::future::pending()) => {}
            _ = unfurl.run(std::future::pending()) => {}
        }
    } else {
        tokio::select! {
            _ = sender.run(wait_stop()) => {}
            _ = doorbell.run(std::future::pending()) => {}
            _ = events.run(std::future::pending()) => {}
        }
    }
    let _ = alert_task.await;
    Ok(())
}

async fn shutdown_signal() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = interrupt => {}
        _ = terminate => {}
    }
    tracing::info!("shutdown signal received");
}
