//! Installation alert send record (`installation_alert_audit`, ADR-0234 D4 · H5 · #7118).
//!
//! The sender (`momo_relay`, column INSERT on (event, result) alone, so no `RETURNING`) records a
//! closed event and result; id and `recorded_at` are defaults. There is no workspace, address,
//! payload, secret or error-text column, `momo_app` reads only under the GUC below, nothing logs.

use sqlx::PgPool;

/// The session setting the FORCEd operator read policy is keyed on.
pub const INSTALLATION_ALERT_ADMIN_GUC: &str = "app.installation_alert_admin";

/// A closed word list: the enum, every variant (`ALL`) and the word stored for each.
macro_rules! closed_words {
    ($(#[$doc:meta])* $name:ident { $($variant:ident => $word:literal,)+ }) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name { $($variant,)+ }

        impl $name {
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $word,)+ }
            }
        }
    };
}

closed_words!(
    /// Installation alert events (ADR-0234 D4), mirrored by `installation_alert_audit_event_ck`.
    InstallationAlertEvent {
        RelayLagging => "system.relay.lagging",
        RelayRecovered => "system.relay.recovered",
        WebhookSenderStalled => "system.webhook_sender.stalled",
        WebhookSenderRecovered => "system.webhook_sender.recovered",
        PushFailing => "system.push.failing",
        PushRecovered => "system.push.recovered",
        AgentWorkerStalled => "system.agent_worker.stalled",
        AgentWorkerRecovered => "system.agent_worker.recovered",
        SchedulerOverdue => "system.scheduler.overdue",
        SchedulerRecovered => "system.scheduler.recovered",
        StorageFailing => "system.storage.failing",
        StorageRecovered => "system.storage.recovered",
        MigrationMismatch => "system.database.migration_mismatch",
        DatabaseRecovered => "system.database.recovered",
    }
);

closed_words!(
    /// How one send ended: delivered, or given up after the last retry.
    AlertSendResult { Sent => "sent", Failed => "failed", }
);

/// Record one send outcome with the sender's `momo_relay` pool (other roles get SQLSTATE 42501).
pub async fn record_installation_alert(
    pool: &PgPool,
    event: InstallationAlertEvent,
    result: AlertSendResult,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO public.installation_alert_audit (event, result) VALUES ($1, $2)")
        .bind(event.as_str())
        .bind(result.as_str())
        .execute(pool)
        .await?;
    Ok(())
}
