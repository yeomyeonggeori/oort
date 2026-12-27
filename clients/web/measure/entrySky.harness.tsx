import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Input } from "@/design/ui/input";
import { EntryScene } from "@/features/auth/scene/EntryScene";
import "@/design/tokens.css";

// 로그인 전 장면의 하늘(별먼지 고리, #8126)과 입력칸의 밑줄을 실제 엔진에서 재는 하네스. 진짜 `EntryScene`을 세운다.
// 시험은 `src/features/auth/scene/entrySky.browser.test.ts`다.
//
//   ?theme=light|dark   앱에서 고정한 테마(없으면 기기를 따른다)

declare global {
  interface Window {
    /** 로그인에 성공했을 때처럼 장면을 걷는다. */
    leaveEntry: () => void;
  }
}

export function mountEntrySkyHarness(): void {
  const theme = new URLSearchParams(location.search).get("theme");
  if (theme) document.documentElement.dataset.theme = theme;
  const root = createRoot(document.getElementById("root")!);
  window.leaveEntry = () => root.unmount();
  root.render(
    <StrictMode>
      <EntryScene expression="idle">
        <Input className="onboarding-field" aria-label="팀 주소" defaultValue="team" />
      </EntryScene>
    </StrictMode>
  );
}
