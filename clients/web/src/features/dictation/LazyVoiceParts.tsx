import { lazyScreen } from "@/features/common/lazyScreen";

/** 듣는 줄 · 흐린 글 · 안내 한 줄은 마이크를 누를 때 받는다(첫 묶음 밖). 훅이 다 받은 뒤에 세우므로 기다리는 그림이 없다. */
export const VoiceParts = lazyScreen(() => import("./VoiceParts").then((m) => m.VoiceParts), { waiting: null });
