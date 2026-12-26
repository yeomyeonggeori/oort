import { lazyScreen } from "@/features/common/lazyScreen";

/** 처리함은 관리자가 「신고」 칸을 열 때만 받는다(첫 묶음 밖). */
export const ReportsDesk = lazyScreen(() => import("./ReportsDesk").then((m) => m.ReportsDesk));
