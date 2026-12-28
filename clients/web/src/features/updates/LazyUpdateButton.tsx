import { lazyScreen } from "@/features/common/lazyScreen";
import { useUpdateState } from "./store";

const Received = lazyScreen(() => import("./UpdateButton").then((m) => m.UpdateButton), { frame: () => null });

function WhenAsked({ placement }: { placement?: "row" | "rail" }) {
  return useUpdateState().kind === "idle" ? null : <Received placement={placement} />;
}

/** 「업데이트」 단추는 새 판을 물어 본 뒤에만 받는다(#8029). 브라우저 탭은 묻지 않아 늘 `idle`이고, 받을 까닭이 없다. */
export const UpdateButton = Object.assign(WhenAsked, { preload: Received.preload });
