// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/assembly_pg.rs"]
mod assembly_pg;
#[path = "tests/expression_agent_grant_static_guards.rs"]
mod expression_agent_grant_static_guards;
#[path = "tests/media.rs"]
mod media;
#[path = "tests/photo.rs"]
mod photo;
#[path = "tests/set_pg.rs"]
mod set_pg;
#[path = "tests/set_static_guards.rs"]
mod set_static_guards;
#[path = "tests/set_vectors.rs"]
mod set_vectors;
#[path = "tests/storage_pg.rs"]
mod storage_pg;
