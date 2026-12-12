//! ADR-0162 증보 12 EV8 · EV-T6 (#6767) — the install switch **off**: even with the workspace
//! switch on and a live OAuth connection, the Agent Port has no event door and the event methods
//! answer with the bytes of an unknown method. Its own binary because the install switch is a
//! process-wide value.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-server --test agent_port_events_install_off_pg -- --ignored --test-threads=1
//! ```

#[path = "agent_port_events/fixture.rs"]
mod fixture;

use fixture::{
    assert_the_door_is_closed, rpc, seed, start_server, workspace_switch, RECEIVER_HOST,
};
use momo_server::routes::agent_port_events::{install, pin_install_for_tests, EventsInstallConfig};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool};
use serde_json::json;

/// RED: dropping the `if !install().enabled` gate in `door_for`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t6_the_install_switch_off_closes_the_door_even_with_the_workspace_switch_on() {
    pin_install_for_tests(EventsInstallConfig {
        enabled: false,
        allowed_hosts: vec![RECEIVER_HOST.to_string()],
    });
    assert!(!install().enabled);
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_server(momo_app_pool_with_max(8).await).await;
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    // Control: the OAuth credential is a live caller.
    let (status, _) = rpc(&base, &hosted.bearer, "tools/list", json!(9), json!({})).await;
    assert_eq!(
        status, 200,
        "control: the OAuth access credential reaches the Agent Port"
    );
    assert_the_door_is_closed(&su, &base, &hosted, "install switch off").await;
}
