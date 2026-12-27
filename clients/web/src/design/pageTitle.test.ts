import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 메뉴에서 여는 화면의 제목은 한 크기다 (#8126, components.md 「v0.1.52」). 인박스 · 멤버 · 활동 등이 15, AI · 업무가 17이라 화면을 옮길 때마다
// 제목이 커졌다 작아졌다 했다. 굵기도 하나다: 업무만 700이고 나머지는 600이었다. 설정(큰 제목)과 대화(유리 머리)는 다른 머리라 여기 없다.
const FEATURES = join(dirname(fileURLToPath(import.meta.url)), "../features");
const SCREENS = [
  "inbox/InboxRoute", "directory/DirectoryRoute", "activity/ActivityRoute", "drafts/DraftsRoute", "scheduled/ScheduledRoute", "search/SearchRoute",
  "memory/MemoryBrowserRoute", "aiHub/AiHubRoute", "projects/ProjectHome", "projects/ProjectsRoute", "workItems/WorkItemsRoute", "capabilities/SurfaceGate", "capabilities/SurfaceUnavailable", "agentHub/AgentHubRoute", "workstreams/WorkstreamListRoute",
];

describe("화면 제목", () => {
  it.each(SCREENS)("%s의 제목은 text-title이고 굵기는 semibold다", (screen) => {
    const titles = [...readFileSync(join(FEATURES, `${screen}.tsx`), "utf8").matchAll(/<h1\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1]!.split(/\s+/));
    expect(titles.length).toBeGreaterThan(0);
    for (const classes of titles) {
      expect(classes.filter((c) => /^text-(?:timestamp|meta|code|label|body|heading|title|display)$/.test(c))).toEqual(["text-title"]);
      expect(classes.filter((c) => /^(?:font-(?:normal|medium|semibold|bold|extrabold)|weight-\d+)$/.test(c))).toEqual(["font-semibold"]);
    }
  });
});
