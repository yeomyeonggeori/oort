//! Staying quiet (ADR-0217 증보 2026-12-29, #8097): the one way a turn of the team AI ends without a word.
//!
//! In a DM two people share with the helper, a line that goes on from its answer wakes it without a call
//! (`momo_agent::dm_follow`). That rule reads who wrote when and not what was meant, so 「고마워」 wakes it, and so does what one
//! of the two then says to the other. In such a turn, and in no other, the model has a tool more, and is told when to take it.
//!
//! * **Whoever calls it is answered.** After a mention, its name, a quote and in a 1:1 the tool is not on offer, and a model
//!   that asks for it asks for something that does not exist.
//! * **A closed tool.** It takes nothing, and nothing that comes with it is read: neither the room nor a log learns why.
//!
//! What becomes of the turn is the worker's (`team_ai/quiet.rs`).

use momo_agent::dm::FOLLOW_UP_ADDRESSING;
use momo_agent::dm_follow::WakeRule;
use momo_agent::tools::{normalize, ToolDefinition};
use momo_db::{DbError, PgConnection};
use serde_json::json;
use uuid::Uuid;

use crate::team_ai_tools::strict;

pub const TOOL_STAY_QUIET: &str = "stay_quiet";

/// How such a turn ends, in one word everywhere: the code of its run, the outcome of its audit row, the note of its job.
pub const STAYED_QUIET: &str = "stayed_quiet";

/// Which turns may stay quiet, by what started them (`agent_run.input`).
fn may_after(addressing: Option<&str>, wake_rule: Option<&str>) -> bool {
    addressing == Some(FOLLOW_UP_ADDRESSING) && wake_rule == Some(WakeRule::Answer.as_label())
}

/// May the turn of this run stay quiet? What started it is on the run, and nothing a person or a model writes changes it.
pub async fn may_stay_quiet_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<bool, DbError> {
    let started_by: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT input->>'addressing', input->>'wake_rule' FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(run_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(started_by
        .is_some_and(|(addressing, rule)| may_after(addressing.as_deref(), rule.as_deref())))
}

pub fn stay_quiet_definition() -> ToolDefinition {
    ToolDefinition {
        name: TOOL_STAY_QUIET,
        description: "이번 글에 답하지 않고 물러난다. 대화에는 아무것도 남지 않는다. \
                      너에게 한 말이 아니거나 답할 것이 없을 때만 쓴다.",
        parameters: strict(json!({}), &[]),
    }
}

/// Did the model stay quiet? Whatever else it asked for or wrote with it is left where it is.
pub fn is_stay_quiet(tool: &str) -> bool {
    normalize(tool) == normalize(TOOL_STAY_QUIET)
}

/// What the model is told of the line, after everything else of the turn that holds it: the lines before it end with 「그 부탁에
/// 답해」.
pub fn told(turn: &str) -> String {
    format!(
        "{turn}\n\n\
         맨 위의 글은 너를 부르지 않고, 네가 한 답에 이어서 쓴 글이야. 너에게 묻거나 부탁한 말이면 답해. 너에게 한 말이 \
         아니거나(이 대화의 다른 사람에게 한 말) 답할 것이 없으면(고마워, 알겠어) `{TOOL_STAY_QUIET}` 도구를 불러 물러나. \
         그때는 글을 쓰지 마. 답할 것이 없다는 말도 쓰지 마."
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::dm::{stamp_addressing, Addressing};
    use serde_json::Value;

    fn may(addressing: Addressing) -> bool {
        let mut input = json!({});
        stamp_addressing(&mut input, addressing);
        may_after(input["addressing"].as_str(), input["wake_rule"].as_str())
    }

    /// Revert: look at the addressing alone, and a turn somebody called by name may stay quiet.
    #[test]
    fn only_a_line_that_goes_on_from_an_answer_may_be_met_with_silence() {
        assert!(may(Addressing::FollowUp(WakeRule::Answer)));
        for called in [
            Addressing::FollowUp(WakeRule::Name),
            Addressing::FollowUp(WakeRule::Quote),
            Addressing::Mention,
            Addressing::DirectMessage,
            Addressing::ThreadReply,
            Addressing::Signal,
        ] {
            assert!(!may(called), "{called:?}");
        }
        assert!(!may_after(None, None), "a run that says nothing of it");
        assert!(!may_after(None, Some("answer")));
    }

    #[test]
    fn the_tool_takes_nothing_and_the_turn_ends_with_when_to_take_it() {
        let tool = stay_quiet_definition();
        assert_eq!(tool.parameters["properties"], json!({}));
        assert_eq!(tool.parameters["additionalProperties"], Value::Bool(false));
        assert!(is_stay_quiet("Stay-Quiet ") && !is_stay_quiet("read_conversation"));
        let turn = told("고마워요");
        assert!(turn.starts_with("고마워요\n\n"), "{turn}");
        for said in [
            "부르지 않고",
            "너에게 한 말이 아니거나",
            "답할 것이 없으면",
            "`stay_quiet`",
        ] {
            assert!(turn.contains(said), "{said}: {turn}");
        }
    }
}
