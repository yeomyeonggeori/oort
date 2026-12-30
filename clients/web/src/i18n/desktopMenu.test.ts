import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { desktopMenuLabels } from "./desktopMenu";
import { createAppLocale } from "./localeStore";

// The shell's test reads the same file (`locale.rs`): what is sent here is what it takes there.
const taken = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../desktop/src-tauri/tests/fixtures/menu_labels.json", import.meta.url)), "utf8")
) as Record<string, unknown>;

async function labels(language: "ko-KR" | "en-US") {
  const port = {
    readPreference: () => language,
    writePreference: () => {},
    readDevice: () => ({ languages: [language], timeZone: "Asia/Seoul" }),
  };
  return desktopMenuLabels((await createAppLocale(port, { applyLang: () => {} })).service);
}

const words = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Object.values(value as object).flatMap(words);

describe("the native menu's words", () => {
  it("are the ones the shell takes, field for field", async () => {
    expect(await labels("en-US")).toEqual(taken);
  });

  it("are in the person's language", async () => {
    expect((await labels("ko-KR")).cli.install).toBe("명령줄 도구 설치");
  });

  // One word it refuses and the shell keeps the menu it had, in the other language.
  it.each(["ko-KR", "en-US"] as const)("fit the shell's limit in %s", async (language) => {
    for (const word of words(await labels(language))) {
      expect(word.trim()).not.toBe("");
      expect(new TextEncoder().encode(word).length, word).toBeLessThanOrEqual(256);
      // eslint-disable-next-line no-control-regex -- the shell refuses these characters
      expect(word).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });
});
