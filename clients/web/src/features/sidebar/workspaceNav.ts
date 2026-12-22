import { AI_HUB_COPY, AI_HUB_PATH } from "@momo/core/features/ai/aiHubModel";

/** 「AI」 허브 입구(AIH-3). 에이전트 명부도 그 안에 있다(#8081). */
export const AI_HUB_NAV = {
  to: AI_HUB_PATH,
  label: AI_HUB_COPY.name,
} as const;

/** 에이전트 상세 화면. 사이드바 줄은 없고(#8081) AI의 명부와 옛 주소가 여기로 온다. */
export const AGENTS_NAV = {
  to: "/agents",
  labelKey: "sidebar.destinations.agents",
} as const;
