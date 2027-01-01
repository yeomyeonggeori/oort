// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { FakeDictationShell } from "@/testing/dictationShell";

// 설정 › 기기의 「말로 쓰기」 한 줄 (#8098, ADR-0232 증보 2의 6): 받아 둔 것의 크기를 말하고 지운다. 받아 둔 것이 없거나 맥 앱이 아니면 없다.

const shell = vi.hoisted(() => ({ mac: true, now: null as unknown as import("@/testing/dictationShell").FakeDictationShell }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isMacDesktop: () => shell.mac,
}));
vi.mock("@/lib/tauriDictation", () => ({
  keptDictation: () => shell.now.bridge.keptDictation(),
  dropDictation: (what: "talk" | "download" | "kept") => shell.now.bridge.dropDictation(what),
}));

import { VoiceWritingRow } from "./VoiceWritingRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const locale = await koreanLocale();
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  shell.mac = true;
  shell.now = new FakeDictationShell();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = () => act(async () => root.render(createElement(LocaleProvider, { locale, children: createElement(VoiceWritingRow) })));
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="voice-writing-delete"]');

describe("설정의 「말로 쓰기」", () => {
  it("받아 둔 크기를 말하고, 지우면 줄이 사라진다", async () => {
    shell.now.kept = 44_445_509;
    await show();
    expect(host.textContent).toBe("말로 쓰기44MB를 받아 뒀어요지우기");
    await act(async () => button()!.click());
    expect(shell.now.asked).toEqual(["drop kept"]);
    expect(host.textContent).toBe("");
  });

  it("지우지 못했으면 줄이 남고 그렇게 말한다", async () => {
    shell.now.kept = 44_445_509;
    vi.spyOn(shell.now.bridge, "dropDictation").mockRejectedValue(new Error("busy"));
    await show();
    await act(async () => button()!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("지우지 못했어요. 다시 눌러 주세요.");
    expect(button()).not.toBeNull();
  });

  it("받아 둔 것이 없거나 맥 앱이 아니면 없다", async () => {
    await show();
    expect(host.textContent).toBe("");
    shell.mac = false;
    shell.now.kept = 44_445_509;
    await show();
    expect(host.textContent).toBe("");
  });
});
