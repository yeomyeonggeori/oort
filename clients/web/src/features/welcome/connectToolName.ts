import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { HARNESS_LABEL } from "@momo/core/features/onboarding/aiConnect";

/** 연결 장에서 부르는 도구 이름(시안 12-30). 다른 화면의 이름은 그대로다. */
export const CONNECT_TOOL_NAME: Readonly<Record<LocalHarnessId, string>> = { ...HARNESS_LABEL, codex: "Codex" };
