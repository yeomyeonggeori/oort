// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/attachment_content_sha256_pg.rs"]
mod attachment_content_sha256_pg;
#[path = "tests/conformance_pg.rs"]
mod conformance_pg;
#[path = "tests/dedicated_cometto_pg.rs"]
mod dedicated_cometto_pg;
#[path = "tests/member_block_pg.rs"]
mod member_block_pg;
#[path = "tests/moderation_intake_pg.rs"]
mod moderation_intake_pg;
#[path = "tests/signal_state_pg.rs"]
mod signal_state_pg;
#[path = "tests/tenant_catalog_pg.rs"]
mod tenant_catalog_pg;
#[path = "tests/toast_lz4_pg.rs"]
mod toast_lz4_pg;
