// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/attach.rs"]
mod attach;
#[path = "tests/attach_changes.rs"]
mod attach_changes;
#[path = "tests/channel_name_fold.rs"]
mod channel_name_fold;
#[path = "tests/cli_process.rs"]
mod cli_process;
#[path = "tests/mcp_bridge.rs"]
mod mcp_bridge;
#[path = "tests/server_e2e_pg.rs"]
mod server_e2e_pg;
#[path = "tests/wire_constants.rs"]
mod wire_constants;
