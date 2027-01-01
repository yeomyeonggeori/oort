//! ADR-0251 5·7절: 사람이 에이전트를 부르는 길마다 부탁한 사람의 허락을 어디서 보는지 적어 둬요.
//!
//! 글을 올리거나 일감 · 기기 인계를 만드는 함수([`MAKES`])를 부르는 곳을 모두 찾아 [`DOORS`]와 맞춰요.
//!
//! * 목록에 없는 길이 생기거나 있던 길이 사라지면 빨개져요. 새 길은 허락을 어디서 보는지 적어야 해요.
//! * [`Door::Checks`]인 길은 그 함수의 몸 안에서 정해진 순서로 확인을 불러야 해요. 확인을 빼거나 순서를 바꾸면 빨개져요.
//! * 실제로 막는지는 `ai_consent_pg`와 기기 · 잠금 화면 · 도구의 시험이 봐요.

use super::agent_identity_doors::calls;
use super::recent_context_doors::{functions, sources};
use std::collections::{BTreeMap, BTreeSet};

/// 글이나 일감, 기기 인계를 만드는 함수예요.
const MAKES: &[&str] = &[
    "deliver_message_in_tx",
    "deliver_message_via_in_tx",
    "deliver_schedule_in_tx",
    "route_agent_mentions_in_tx",
    "route_to_in_tx",
    "insert_schedule_in_tx",
    "edit_pending_in_tx",
    "rearm_failed_in_tx",
    "create_agent_run_in_tx",
    "create_agent_run_from_in_tx",
    "create_held_agent_run_in_tx",
    "create_held_agent_run_from_in_tx",
    "enqueue_granted_mention_job_in_tx",
    "enqueue_forwarded_teammate_job_in_tx",
    "insert_work_control_in_tx",
    "insert_admission_in_tx",
];

#[derive(Debug, Clone, Copy)]
enum Door {
    /// 이 함수가 `by`로 확인해요. `after`를 모두 부른 뒤, `before`를 부르기 전이에요.
    Checks {
        by: &'static str,
        after: &'static [&'static str],
        before: &'static [&'static str],
    },
    /// 확인하는 다른 길로 넘겨요.
    GoesTo(&'static str),
    /// 여기서는 부탁한 사람을 확인하지 않아요. 까닭을 적어요.
    Elsewhere(&'static str),
}
use Door::{Checks, Elsewhere, GoesTo};

const DELIVER: &str = "deliver_message_via_in_tx";
const DEVICE: Door = Checks {
    by: "device_in_tx",
    after: &[],
    before: &["authorize_human_control_in_tx", "insert_work_control_in_tx"],
};

#[rustfmt::skip]
const DOORS: &[(&str, &str, Door)] = &[
    ("bins/momo-agent-worker/src/a2a.rs", "route_a2a_mentions_with_shared_runner_in_tx", Elsewhere("에이전트가 다른 에이전트를 불러요. 처음 부탁한 사람은 일감을 넘길 때 확인해요")),
    ("bins/momo-agent-worker/src/lib.rs", "commit_provider_required", Elsewhere("보낼 곳이 없다고 알리는 첫 인사예요")),
    ("bins/momo-agent-worker/src/lib.rs", "ensure_welcome_run", Elsewhere("멤버의 글을 싣지 않는 첫 인사예요")),
    ("bins/momo-agent-worker/src/team_ai/listen.rs", "give_it_a_turn", Elsewhere("부르지 않은 글이에요. 판단하기 전에 글쓴이별로 확인해요")),
    ("bins/momo-agent-worker/src/tool_exec.rs", "spawn_session_in_tx", Elsewhere("에이전트가 도구로 시작하는 일이에요")),
    ("bins/momo-server/src/scheduler.rs", "deliver_schedule_in_tx", GoesTo("deliver_message_in_tx")),
    ("bins/momo-server/src/scheduler.rs", "send", GoesTo("deliver_schedule_in_tx")),
    ("bins/momo-server/src/routes/agent_initiative.rs", "initiate_in_tx", Elsewhere("에이전트가 먼저 꺼낸 일이에요")),
    ("bins/momo-server/src/routes/agent_mentions.rs", "enqueue_turn_in_tx", Elsewhere("보내기의 거래 안이에요. deliver_message_via_in_tx가 바로 뒤에 확인하고 함께 되돌려요")),
    ("bins/momo-server/src/routes/agent_mentions.rs", "in_place_grant_card", Elsewhere("보내기의 거래 안이에요. deliver_message_via_in_tx가 바로 뒤에 확인하고 함께 되돌려요")),
    ("bins/momo-server/src/routes/agent_mentions.rs", "route_agent_mentions_in_tx", Elsewhere("받을 에이전트를 부른 쪽에 알려요. 사람의 글은 deliver_message_via_in_tx가 확인해요")),
    ("bins/momo-server/src/routes/agent_port_tools.rs", "message_post", Elsewhere("에이전트가 쓴 글이에요")),
    ("bins/momo-server/src/routes/agent_runs.rs", "create", Checks { by: "check_in_tx", after: &["create_agent_run_from_in_tx", "admit_team_subscription_turn_in_tx"], before: &["emit_outbox"] }),
    ("bins/momo-server/src/routes/approvals.rs", "execute_workspace_action", Elsewhere("올릴 때 확인한 글이에요. 승인 뒤 일감을 넘길 때 다시 확인해요")),
    ("bins/momo-server/src/routes/deliver.rs", "deliver_message_in_tx", GoesTo(DELIVER)),
    ("bins/momo-server/src/routes/deliver.rs", "deliver_message_via_in_tx", Checks { by: "check_in_tx", after: &["route_agent_mentions_in_tx"], before: &[] }),
    ("bins/momo-server/src/routes/dm_agent_calls.rs", "again_in_tx", Checks { by: "check_in_tx", after: &["callable_in_tx"], before: &["settle_overdue_in_tx", "insert_admission_in_tx"] }),
    ("bins/momo-server/src/routes/dm_agents.rs", "insert_admission_in_tx", Elsewhere("승인 요청 한 줄을 만들어요. 부른 쪽이 이 목록에 있어요")),
    ("bins/momo-server/src/routes/dm_agents.rs", "propose_in_tx", Elsewhere("보내기의 거래 안이에요. deliver_message_via_in_tx가 바로 뒤에 확인하고 함께 되돌려요")),
    ("bins/momo-server/src/routes/dm_agents.rs", "propose_pre_admission_in_tx", Elsewhere("글 없이 자리만 줘요. 모두 허락해도 일감이 없어요")),
    ("bins/momo-server/src/routes/dm_agents.rs", "propose_without_message_in_tx", Elsewhere("글 없이 자리만 줘요. 모두 허락해도 일감이 없어요")),
    ("bins/momo-server/src/routes/hosted_agent_connections.rs", "decide_teammate_forward", Elsewhere("올릴 때 확인한 글이에요. 확인 뒤 일감을 넘길 때 다시 확인해요")),
    ("bins/momo-server/src/routes/invited_requests.rs", "what_is_left_goes_on_in_tx", Elsewhere("올릴 때 확인한 글이 다시 제 길을 가요. 일감을 넘길 때 다시 확인해요")),
    ("bins/momo-server/src/routes/messages.rs", "send", GoesTo(DELIVER)),
    ("bins/momo-server/src/routes/push_reply.rs", "reply", GoesTo(DELIVER)),
    ("bins/momo-server/src/routes/scheduled_messages.rs", "create", Checks { by: "scheduled_consent_in_tx", after: &["insert_schedule_in_tx"], before: &["record_created_in_tx"] }),
    ("bins/momo-server/src/routes/scheduled_messages.rs", "send_now", GoesTo("deliver_schedule_in_tx")),
    ("bins/momo-server/src/routes/scheduled_messages.rs", "update", Checks { by: "scheduled_consent_in_tx", after: &["edit_pending_in_tx", "rearm_failed_in_tx"], before: &["attachments_of"] }),
    ("bins/momo-server/src/routes/welcome.rs", "enqueue_hosted_welcome_in_tx", Elsewhere("멤버의 글을 싣지 않는 첫 인사예요")),
    ("bins/momo-server/src/routes/work_controls.rs", "create_in_tx", Elsewhere("에이전트가 요청하는 일이에요")),
    ("bins/momo-server/src/routes/work_instructions.rs", "send_in_tx", DEVICE),
    ("bins/momo-server/src/routes/work_item_participants.rs", "call_agent_in_tx", GoesTo(DELIVER)),
    ("bins/momo-server/src/routes/work_kill.rs", "kill_in_tx", Elsewhere("일을 멈춰요")),
    ("bins/momo-server/src/routes/work_permissions.rs", "decide_in_tx", Elsewhere("맡긴 일의 허용 여부만 답해요")),
    ("bins/momo-server/src/routes/work_sessions.rs", "resume_in_tx", DEVICE),
    ("bins/momo-server/src/routes/work_spawns.rs", "spawn_in_tx", DEVICE),
    ("crates/momo-agent/src/run.rs", "create_agent_run_in_tx", Elsewhere("일감 한 줄을 만들어요. 부른 쪽이 이 목록에 있어요")),
    ("crates/momo-agent/src/run.rs", "create_held_agent_run_in_tx", Elsewhere("일감 한 줄을 만들어요. 부른 쪽이 이 목록에 있어요")),
];

fn last_call(code: &str, name: &str) -> Option<usize> {
    code.rmatch_indices(name)
        .map(|(at, _)| at)
        .find(|at| calls(&code[at.saturating_sub(1)..], name))
}

fn first_call(code: &str, name: &str) -> Option<usize> {
    code.match_indices(name)
        .map(|(at, _)| at)
        .find(|at| calls(&code[at.saturating_sub(1)..at + name.len() + 1], name))
}

/// 이 길이 적힌 대로 확인하지 않는 까닭이에요.
fn broken(name: &str, code: &str, door: Door) -> Vec<String> {
    let Checks { by, after, before } = door else {
        return Vec::new();
    };
    let Some(checked) = last_call(code, by) else {
        return vec![format!("{name}: {by} 확인이 없어요")];
    };
    let mut wrong = Vec::new();
    for earlier in after {
        if last_call(code, earlier).is_none_or(|at| at > checked) {
            wrong.push(format!("{name}: {earlier} 뒤에 확인해야 해요"));
        }
    }
    for later in before {
        if first_call(code, later).is_none_or(|at| at < checked) {
            wrong.push(format!("{name}: {later} 앞에서 확인해야 해요"));
        }
    }
    wrong
}

fn makers(text: &str) -> Vec<(String, String)> {
    functions(text)
        .into_iter()
        .filter(|function| MAKES.iter().any(|name| calls(&function.code, name)))
        .map(|function| (function.name, function.code))
        .collect()
}

#[test]
fn every_way_of_handing_words_over_says_where_consent_is_checked() {
    let listed: BTreeMap<(&str, &str), Door> = DOORS
        .iter()
        .map(|(file, name, door)| ((*file, *name), *door))
        .collect();
    assert_eq!(listed.len(), DOORS.len(), "함수마다 한 줄이에요");
    let (mut wrong, mut seen) = (Vec::new(), BTreeSet::new());
    for (file, text) in sources() {
        for (name, code) in makers(&text) {
            match listed.get(&(file.as_str(), name.as_str())) {
                None => wrong.push(format!("{file}: {name}이 목록에 없어요")),
                Some(door) => wrong.extend(broken(&name, &code, *door)),
            }
            seen.insert((file.clone(), name));
        }
    }
    for (file, name) in listed.keys() {
        if !seen.contains(&(file.to_string(), name.to_string())) {
            wrong.push(format!("{file}: {name}은 이제 그런 길이 아니에요"));
        }
    }
    for (_, name, door) in DOORS {
        match door {
            GoesTo(next) => assert!(
                DOORS
                    .iter()
                    .any(|(_, other, door)| other == next && !matches!(door, Elsewhere(_))),
                "{name}이 넘기는 {next}도 확인해야 해요"
            ),
            Elsewhere(why) => assert!(!why.is_empty(), "{name}"),
            Checks { .. } => {}
        }
    }
    assert_eq!(wrong, Vec::<String>::new());
}

/// 새 길과 확인을 빠뜨린 길을 위의 시험이 알아보나요.
#[test]
fn a_new_way_and_a_forgotten_check_are_seen() {
    let new = r#"
        /// deliver_message_in_tx() 주석은 부른 것이 아니에요.
        fn quiet() { let _ = "deliver_message_in_tx()"; }
        async fn sneaks(conn: &mut PgConnection) { deliver_message_in_tx(conn, request).await; }
    "#;
    let found: Vec<String> = makers(new).into_iter().map(|(name, _)| name).collect();
    assert_eq!(found, ["sneaks"]);
    let ok = "{ device_in_tx(c); authorize_human_control_in_tx(c); insert_work_control_in_tx(c) }";
    assert_eq!(broken("door", ok, DEVICE), Vec::<String>::new());
    let late = "{ authorize_human_control_in_tx(c); device_in_tx(c); insert_work_control_in_tx(c) }";
    assert_eq!(broken("door", late, DEVICE).len(), 1);
    let none = "{ authorize_human_control_in_tx(c); insert_work_control_in_tx(c) }";
    assert_eq!(broken("door", none, DEVICE).len(), 1);
}
