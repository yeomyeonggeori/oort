// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/agent_events_conformance_pg.rs"]
mod agent_events_conformance_pg;
#[path = "tests/agent_events_hosts_e2e_pg.rs"]
mod agent_events_hosts_e2e_pg;
#[path = "tests/alert_probe_pg.rs"]
mod alert_probe_pg;
#[path = "tests/doorbell_dispatch_conformance_pg.rs"]
mod doorbell_dispatch_conformance_pg;
#[path = "tests/doorbell_first_ring_pg.rs"]
mod doorbell_first_ring_pg;
#[path = "tests/event_subscription_public_channel_pg.rs"]
mod event_subscription_public_channel_pg;
#[path = "tests/installation_alert_audit_pg.rs"]
mod installation_alert_audit_pg;
#[path = "tests/slack_discord_delivery_pg.rs"]
mod slack_discord_delivery_pg;
#[path = "tests/webhook_delivery_conformance_pg.rs"]
mod webhook_delivery_conformance_pg;
#[path = "tests/webhook_delivery_ops_pg.rs"]
mod webhook_delivery_ops_pg;
