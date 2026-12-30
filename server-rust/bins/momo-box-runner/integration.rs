// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/box_template.rs"]
mod box_template;
#[path = "tests/closed_schema.rs"]
mod closed_schema;
#[path = "tests/config.rs"]
mod config;
#[path = "tests/delete_guard.rs"]
mod delete_guard;
#[path = "tests/http_wire.rs"]
mod http_wire;
#[path = "tests/lifecycle.rs"]
mod lifecycle;
#[path = "tests/no_volume_reads.rs"]
mod no_volume_reads;
#[path = "tests/reconcile.rs"]
mod reconcile;
#[path = "tests/verbs_are_closed.rs"]
mod verbs_are_closed;
