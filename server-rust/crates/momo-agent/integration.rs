// 각 시험 모듈은 자체 도우미를 불러온다.
#![allow(clippy::duplicate_mod)]

#[path = "tests/approval_pg.rs"]
mod approval_pg;
#[path = "tests/audience_history_floor_pg.rs"]
mod audience_history_floor_pg;
#[path = "tests/conformance_pg.rs"]
mod conformance_pg;
#[path = "tests/memory_eval.rs"]
mod memory_eval;
#[path = "tests/memory_eval_pg.rs"]
mod memory_eval_pg;
#[path = "tests/memory_serving_eval_pg.rs"]
mod memory_serving_eval_pg;
#[path = "tests/team_ai_task_static_guards.rs"]
mod team_ai_task_static_guards;
