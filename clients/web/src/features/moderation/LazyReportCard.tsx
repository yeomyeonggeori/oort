import { lazyDialog } from "@/features/common/lazyDialog";

/** 신고 창은 신고할 때만 받는다(첫 묶음 밖). 받지 못하면 같은 자리에서 알리고 다시 시도를 준다. */
export const ReportCard = lazyDialog(() => import("./ReportCard").then((m) => m.ReportCard), {
  isOpen: ({ request }) => request !== null,
  close: ({ onClose }) => onClose(),
});
