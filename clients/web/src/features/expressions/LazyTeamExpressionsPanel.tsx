import { lazyScreen } from "@/features/common/lazyScreen";

/** 팀 보관함(올리기 · AI와 만들기 · 관리)은 고르개를 열 때 받는다(#8029). 뼈대와 실패는 고르개 안의 같은 자리에 선다. */
export const TeamExpressionsPanel = lazyScreen(() => import("./TeamExpressionsPanel").then((m) => m.TeamExpressionsPanel));
