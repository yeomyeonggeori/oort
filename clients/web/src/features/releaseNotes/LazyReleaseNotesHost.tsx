import { lazyScreen } from "@/features/common/lazyScreen";
import { useAppVersion } from "@/features/updates/store";

const Received = lazyScreen(() => import("./ReleaseNotesHost").then((m) => m.ReleaseNotesHost), { frame: () => null });

/** 업데이트 뒤 한 번 뜨는 소식은 앱 버전을 아는 맥 앱에서만 받는다(#8029): 브라우저 탭에서는 소식 글 전체가 쓰이지 않는다. */
export function ReleaseNotesHost() {
  return useAppVersion() === null ? null : <Received />;
}
