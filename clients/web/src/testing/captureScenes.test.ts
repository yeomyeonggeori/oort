import { describe, expect, it, vi } from "vitest";
import { createSceneRun, parseScenePatterns, sceneMatches } from "../../scripts/capture-scenes.mjs";

// 전체 화면 캡처의 장면 실행기 (#8032). 옛 도구는 첫 실패에서 멈춰 뒤의 화면을 하나도 남기지 못했다.

describe("캡처 장면 실행기", () => {
  it("장면 하나가 던져도 다음 장면을 돌리고, 실패한 이름을 모은다", async () => {
    const ran: string[] = [];
    const after: [string, boolean][] = [];
    const onFailure = vi.fn();
    const run = createSceneRun({ onFailure, afterScene: (name, failed) => after.push([name, failed]) });
    await run.scene("chat", "light", () => ran.push("chat"));
    await run.scene("composer", "light", () => {
      throw new Error("낡은 가정");
    });
    await run.scene("dm", "light", () => ran.push("dm"));
    expect(ran).toEqual(["chat", "dm"]);
    expect(run.failures.map((failure) => failure.name)).toEqual(["composer"]);
    expect(onFailure).toHaveBeenCalledTimes(1);
    // 던진 장면도 뒷정리를 받는다(연 창을 닫는 자리).
    expect(after).toEqual([["chat", false], ["composer", true], ["dm", false]]);
    expect(run.ran).toBe(3);
  });

  it("묶음 안에서 장면 밖의 코드가 던지면 묶음 이름으로 적고 다음 묶음으로 간다", async () => {
    const run = createSceneRun();
    await run.group("shell", "dark", () => {
      throw new Error("창을 열지 못함");
    });
    const next = vi.fn();
    await run.group("welcome", "dark", () => run.scene("welcome-arrived", "dark", next));
    expect(run.failures).toMatchObject([{ name: "shell", scheme: "dark" }]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("프리뷰나 브라우저가 죽었으면 삼키지 않고 멈춘다", async () => {
    const run = createSceneRun({ isFatal: () => true });
    await expect(
      run.scene("chat", "light", () => {
        throw new Error("preview died");
      })
    ).rejects.toThrow("preview died");
    expect(run.failures).toEqual([]);
  });

  it("CAPTURE_SCENES: 이름 · 묶음 이름 · 별표로 고르고, 아무 데도 안 걸린 이름은 남긴다", async () => {
    const run = createSceneRun({ patterns: parseScenePatterns(" dm, welcome ,mobile-*,오타 ") });
    const ran: string[] = [];
    const scene = (name: string) => run.scene(name, "light", () => ran.push(name));
    await scene("dm");
    await scene("chat");
    await run.group("welcome", "light", async () => {
      await scene("welcome-arrived");
      await scene("welcome-band-joy");
    });
    await scene("mobile-chat");
    expect(ran).toEqual(["dm", "welcome-arrived", "welcome-band-joy", "mobile-chat"]);
    expect(run.unusedPatterns()).toEqual(["오타"]);
    expect(run.known.has("chat")).toBe(true);
  });

  it("별표 말고는 글자 그대로 견준다", () => {
    expect(sceneMatches("shell-1200x760", "shell-1200x760")).toBe(true);
    expect(sceneMatches("shell.1200x760", "shell-1200x760")).toBe(false);
    expect(sceneMatches("mobile-*", "page-mobile-x")).toBe(false);
    expect(parseScenePatterns(undefined)).toEqual([]);
  });
});
