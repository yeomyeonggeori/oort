/**
 * 사람이 에이전트의 실행을 멈추면 서버가 방에 남기는 시스템 줄의 표식(`agent_runs.rs` `CANCEL_PROPS_KIND`, #5067). 작성자는 **멈춘 사람**이지만
 * 그 사람이 한 말이 아니라서 가운데 줄로 그린다(`systemLine.ts`).
 */
export const RUN_CANCELLED_NOTICE_KIND = "agent_run_cancelled";
