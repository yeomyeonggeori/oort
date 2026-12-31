// =============================================================================
// 지도의 항목이 기댈 수 있는 서버 스위치 (ADR-0230 증보 2026-12-30, #8097).
//
// 켜졌는지는 서버만 안다. 여기에는 이름만 있고, 그 이름이 어느 환경 변수인지는 서버의 장부
// (`server-rust/crates/momo-workspace-actions/src/messenger_map_switches.rs`)가 정한다. 둘의 이름이 어긋나면 서버의
// 시험이 멈춘다: 모르는 이름이 붙은 항목은 어느 서버에서도 나오지 않는다.
// =============================================================================

export const MESSENGER_MAP_SWITCHES = ["agentInvites", "dmListen", "projects", "scheduler"] as const;

export type MessengerMapSwitch = (typeof MESSENGER_MAP_SWITCHES)[number];
