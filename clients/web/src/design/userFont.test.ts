import { describe, expect, it } from "vitest";
import {
  applyUserFonts,
  buildFontPickerGroups,
  canQueryLocalFonts,
  effectiveUserFonts,
  FONT_GROUP_CANDIDATES,
  FONT_NAME_MAX,
  FONT_NAME_PATTERN,
  fontStack,
  installedFontsSource,
  KOREAN_MONO_FONT_CANDIDATES,
  KOREAN_SANS_FONT_CANDIDATES,
  loadAvailableFontFamilies,
  loadInstalledFontFamilies,
  normalizeFontName,
  parseFontName,
  probeFontInstalledWithContext,
  resolveFontAvailability,
  setMissingUserFontNames,
} from "./userFont";

class FakeRoot {
  attrs = new Map<string, string>();
  vars = new Map<string, string>();
  style = {
    setProperty: (name: string, value: string) => void this.vars.set(name, value),
    removeProperty: (name: string) => this.vars.delete(name),
  };
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
}

describe("parseFontName", () => {
  it("accepts real family names, Korean included, and folds whitespace", () => {
    for (const name of ["Pretendard", "SF Mono", "D2Coding", "IBM Plex Sans KR", "나눔고딕", "Noto Sans CJK KR", "Fira Code-Retina"]) {
      expect(parseFontName(name)).toEqual({ ok: true, name });
    }
    expect(parseFontName("SF\u2028Mono")).toEqual({ ok: true, name: "SF Mono" });
    expect(parseFontName("  SF   Mono \n")).toEqual({ ok: true, name: "SF Mono" });
  });

  it("treats empty and non-string input as the default (no font)", () => {
    expect(parseFontName("")).toEqual({ ok: true, name: undefined });
    expect(parseFontName("   ")).toEqual({ ok: true, name: undefined });
    expect(parseFontName(undefined)).toEqual({ ok: true, name: undefined });
    expect(parseFontName(42)).toEqual({ ok: true, name: undefined });
  });

  it("rejects every character that could leave the quoted family name", () => {
    for (const bad of [
      "A;B", "A{B", "A}B", "A(B", "A)B", "A'B", 'A"B', "A\\B", "A/B", "A<B", "A>B", "A,B", "A:B",
      "x\"; } body { display:none", "url(https://evil.example/x)", "a\u0000b",
    ]) {
      expect(parseFontName(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: "chars" });
    }
  });

  it("enforces the length ceiling after whitespace folding", () => {
    expect(parseFontName("a".repeat(FONT_NAME_MAX))).toEqual({ ok: true, name: "a".repeat(FONT_NAME_MAX) });
    expect(parseFontName("a".repeat(FONT_NAME_MAX + 1))).toEqual({ ok: false, reason: "long" });
  });

  it("normalizeFontName maps rejects to undefined", () => {
    expect(normalizeFontName('x"; y')).toBeUndefined();
    expect(normalizeFontName("Pretendard")).toBe("Pretendard");
  });
});

describe("applyUserFonts", () => {
  it("sets the CSS variable with a system fallback and the gating attribute", () => {
    const root = new FakeRoot();
    applyUserFonts({ fontSans: "Pretendard", fontMono: "D2Coding" }, { documentElement: root });
    expect(root.vars.get("--font-user-sans")).toBe('"Pretendard", var(--font-sans)');
    expect(root.vars.get("--font-user-mono")).toBe('"D2Coding", var(--font-mono)');
    expect(root.attrs.has("data-font-sans")).toBe(true);
    expect(root.attrs.has("data-font-mono")).toBe(true);
  });

  it("always ends the stack with the system variable", () => {
    expect(fontStack("X", "--font-sans")).toMatch(/, var\(--font-sans\)$/);
    expect(fontStack("X", "--font-mono")).toMatch(/, var\(--font-mono\)$/);
  });

  it("clears the variable and attribute when the value is absent or broken", () => {
    const root = new FakeRoot();
    applyUserFonts({ fontSans: "Pretendard", fontMono: "D2Coding" }, { documentElement: root });
    applyUserFonts({ fontSans: undefined, fontMono: 'bad"; x' }, { documentElement: root });
    expect(root.vars.size).toBe(0);
    expect(root.attrs.size).toBe(0);
  });
});

describe("queryLocalFonts branches (fake host)", () => {
  it("reports unsupported when the API is missing", async () => {
    expect(canQueryLocalFonts({})).toBe(false);
    expect(await loadInstalledFontFamilies({})).toEqual({ status: "unsupported" });
  });

  it("dedupes, drops unsafe names, and sorts the families", async () => {
    const host = {
      queryLocalFonts: async () => [
        { family: "Menlo" }, { family: "Menlo" }, { family: "D2Coding" }, { family: 'Bad";' }, { family: 3 },
      ],
    };
    expect(canQueryLocalFonts(host)).toBe(true);
    expect(await loadInstalledFontFamilies(host)).toEqual({ status: "ok", families: ["D2Coding", "Menlo"] });
  });

  it("maps permission errors to denied and anything else to error", async () => {
    const reject = (name: string) => ({
      queryLocalFonts: async () => {
        const error = new Error("x");
        error.name = name;
        throw error;
      },
    });
    expect(await loadInstalledFontFamilies(reject("NotAllowedError"))).toEqual({ status: "denied" });
    expect(await loadInstalledFontFamilies(reject("SecurityError"))).toEqual({ status: "denied" });
    expect(await loadInstalledFontFamilies(reject("TypeError"))).toEqual({ status: "error" });
  });
});

describe("the boot script's name rule is this module's rule", () => {
  it("carries the same allow pattern and ceiling", async () => {
    const { readFileSync } = await import("node:fs");
    const boot = readFileSync(new URL("../../public/theme-boot.js", import.meta.url), "utf8");
    expect(boot).toContain(JSON.stringify(FONT_NAME_PATTERN));
    expect(boot).toContain(`FONT_NAME_MAX = ${FONT_NAME_MAX};`);
  });
});

describe("missing font fallback & availability (#6603)", () => {
  it("drops a missing font from the DOM so CSS renders the system font while keeping the other field", () => {
    const root = new FakeRoot();
    const effective = effectiveUserFonts(
      { fontSans: "NoSuchFontOnDevice", fontMono: "D2Coding" },
      { sans: "missing", mono: "installed" }
    );
    expect(effective).toEqual({ fontSans: undefined, fontMono: "D2Coding" });

    applyUserFonts({ fontSans: "NoSuchFontOnDevice", fontMono: "D2Coding" }, { documentElement: root });
    expect(root.attrs.has("data-font-sans")).toBe(true);
    applyUserFonts(
      { fontSans: "NoSuchFontOnDevice", fontMono: "D2Coding" },
      { documentElement: root },
      { missing: { sans: true, mono: false } }
    );
    expect(root.attrs.has("data-font-sans")).toBe(false);
    expect(root.vars.has("--font-user-sans")).toBe(false);
    expect(root.attrs.has("data-font-mono")).toBe(true);
    expect(root.vars.get("--font-user-mono")).toBe('"D2Coding", var(--font-mono)');
  });

  it("checks the authoritative installed list case-insensitively and NFC-normalized", () => {
    const installed = ["Apple SD Gothic Neo", "Menlo", "나눔고딕"];
    expect(resolveFontAvailability("apple sd gothic neo", installed)).toBe("installed");
    expect(resolveFontAvailability("나눔고딕".normalize("NFD"), installed)).toBe("installed");
    expect(resolveFontAvailability("Pretendard", installed)).toBe("missing");
    expect(resolveFontAvailability(undefined, installed)).toBe("installed");
  });

  it("falls back to the local canvas width probe when no installed list is loaded yet", () => {
    const makeCtx = (installedNames: ReadonlySet<string>) => {
      let current = "";
      return {
        get font() {
          return current;
        },
        set font(value: string) {
          current = value;
        },
        measureText(text: string) {
          for (const name of installedNames) {
            if (current.includes(`"${name}"`)) return { width: text.length * 14.5 };
          }
          if (current.includes("monospace")) return { width: text.length * 12 };
          if (current.includes("serif")) return { width: text.length * 11 };
          return { width: text.length * 10 };
        },
      };
    };

    const ctx = makeCtx(new Set(["Pretendard"]));
    expect(probeFontInstalledWithContext("Pretendard", ctx)).toBe("installed");
    expect(probeFontInstalledWithContext("NoSuchFontXYZ", ctx)).toBe("missing");
    expect(probeFontInstalledWithContext("Pretendard", null)).toBe("unknown");
    expect(probeFontInstalledWithContext('Bad"; x', ctx)).toBe("missing");

    expect(
      resolveFontAvailability("NoSuchFontXYZ", null, (name) => probeFontInstalledWithContext(name, ctx))
    ).toBe("missing");
    expect(
      resolveFontAvailability("Pretendard", null, (name) => probeFontInstalledWithContext(name, ctx))
    ).toBe("installed");
  });

  it("remembers missing font names on the live document across re-applies and resets cleanly", () => {
    setMissingUserFontNames({ sans: "MissingFont", mono: null });
    try {
      const root = new FakeRoot();
      // Passing explicit doc stays pure; clearing state afterwards avoids leakage.
      applyUserFonts({ fontSans: "MissingFont" }, { documentElement: root });
      expect(root.attrs.has("data-font-sans")).toBe(true);
    } finally {
      setMissingUserFontNames({ sans: null, mono: null });
    }
  });
});

describe("buildFontPickerGroups (#6603)", () => {
  it("puts only installed Korean fonts in the language group for ko-KR and puts remaining installed fonts below", () => {
    const groups = buildFontPickerGroups({
      kind: "sans",
      locale: "ko-KR",
      installedFamilies: [
        "Menlo",
        "Arial",
        "Apple SD Gothic Neo",
        "AppleMyungjo",
        "나눔바른고딕",
        "Hiragino Sans",
        ".AppleSystemUIFont",
      ],
    });

    expect(groups.languageGroup).toBe("ko");
    expect(groups.language).toEqual([
      { name: "Apple SD Gothic Neo", installed: true },
      { name: "AppleMyungjo", installed: true },
      { name: "나눔바른고딕", installed: true },
    ]);
    // Uninstalled recommendations (including Windows-only Malgun Gothic) are not drawn.
    expect(groups.language.some((item) => item.name === "Pretendard")).toBe(false);
    expect(groups.language.some((item) => item.name === "Malgun Gothic")).toBe(false);

    // Second group has only the remaining installed fonts, sorted, with zero duplicates or hidden fonts.
    expect(groups.installed).toEqual([
      { name: "Arial", installed: true },
      { name: "Hiragino Sans", installed: true },
      { name: "Menlo", installed: true },
    ]);
  });

  it("matches the language group to ja-JP, zh-Hans, and zh-Hant and omits it for en-US, es-419, and fr-FR", () => {
    const families = [
      "Apple SD Gothic Neo",
      "Arial",
      "BiauKaiTC",
      "Hiragino Sans",
      "Hiragino Sans GB",
      "Menlo",
      "PingFang SC",
      "PingFang TC",
      "YuGothic",
    ];

    const ja = buildFontPickerGroups({ kind: "sans", locale: "ja-JP", installedFamilies: families });
    expect(ja.languageGroup).toBe("ja");
    expect(ja.language.map((item) => item.name)).toEqual(["Hiragino Sans", "YuGothic"]);
    expect(ja.installed.map((item) => item.name)).not.toContain("Hiragino Sans");
    expect(ja.installed.map((item) => item.name)).toContain("Apple SD Gothic Neo");

    const sc = buildFontPickerGroups({ kind: "sans", locale: "zh-Hans", installedFamilies: families });
    expect(sc.languageGroup).toBe("zh-Hans");
    expect(sc.language.map((item) => item.name)).toEqual(["PingFang SC", "Hiragino Sans GB"]);
    expect(sc.installed.map((item) => item.name)).toContain("PingFang TC");

    const tc = buildFontPickerGroups({ kind: "sans", locale: "zh-Hant", installedFamilies: families });
    expect(tc.languageGroup).toBe("zh-Hant");
    expect(tc.language.map((item) => item.name)).toEqual(["PingFang TC", "BiauKaiTC"]);
    expect(tc.installed.map((item) => item.name)).toContain("PingFang SC");

    for (const latinLocale of ["en-US", "es-419", "fr-FR"] as const) {
      const latin = buildFontPickerGroups({
        kind: "sans",
        locale: latinLocale,
        installedFamilies: families,
      });
      expect(latin.languageGroup, latinLocale).toBeNull();
      expect(latin.language, latinLocale).toEqual([]);
      expect(latin.installed.map((item) => item.name), latinLocale).toEqual(
        [...families].sort((a, b) => a.localeCompare(b))
      );
    }
  });

  it("places installed language monospace candidates first for code fonts and drops absent candidates", () => {
    const groups = buildFontPickerGroups({
      kind: "mono",
      locale: "ko-KR",
      installedFamilies: ["Menlo", "D2Coding", "SF Mono"],
    });
    expect(groups.languageGroup).toBe("ko");
    expect(groups.language).toEqual([{ name: "D2Coding", installed: true }]);
    expect(groups.installed.map((item) => item.name)).toEqual(["Menlo", "SF Mono"]);
  });

  it("uses the curated lists with valid names only and makes zero network references", async () => {
    for (const groupLists of Object.values(FONT_GROUP_CANDIDATES)) {
      for (const name of [...groupLists.sans, ...groupLists.mono]) {
        expect(parseFontName(name), name).toEqual({ ok: true, name });
      }
    }
    for (const name of [...KOREAN_SANS_FONT_CANDIDATES, ...KOREAN_MONO_FONT_CANDIDATES]) {
      expect(parseFontName(name), name).toEqual({ ok: true, name });
    }
    const { readFileSync } = await import("node:fs");
    for (const rel of [
      "./userFont.ts",
      "../features/settings/FontPicker.tsx",
      "../features/settings/FontFamilyRows.tsx",
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      const code = src
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      const forbiddenNetworkOrFontRule = new RegExp(
        ["\\bfetch\\(", "XMLHttpRequest", "WebSocket", "@" + "font-face", "https?://"].join("|"),
        "i"
      );
      expect(code, rel).not.toMatch(forbiddenNetworkOrFontRule);
    }
  });
});

describe("installedFontsSource & loadAvailableFontFamilies (#6603)", () => {
  it("routes macOS desktop through the shell loader and browser through queryLocalFonts", async () => {
    const browserHost = { queryLocalFonts: async () => [{ family: "Menlo" }, { family: ".SF NS" }] };
    expect(installedFontsSource({}, true)).toBe("desktop");
    expect(installedFontsSource(browserHost, false)).toBe("browser");
    expect(installedFontsSource({}, false)).toBe("none");

    const desktopResult = await loadAvailableFontFamilies({}, true, async () => ({
      status: "ok",
      families: ["Apple SD Gothic Neo", "Menlo"],
      fonts: [
        { name: "Apple SD Gothic Neo", localizedName: "Apple SD 산돌고딕 Neo", languages: ["ko"] },
        { name: "Menlo", languages: [] },
      ],
    }));
    expect(desktopResult).toEqual({
      status: "ok",
      families: ["Apple SD Gothic Neo", "Menlo"],
      fonts: [
        { name: "Apple SD Gothic Neo", localizedName: "Apple SD 산돌고딕 Neo", languages: ["ko"] },
        { name: "Menlo", languages: [] },
      ],
    });

    const browserResult = await loadAvailableFontFamilies(browserHost, false);
    expect(browserResult).toEqual({ status: "ok", families: ["Menlo"] });
    expect(browserResult.status === "ok" ? browserResult.fonts : undefined).toBeUndefined();
  });
});

describe("buildFontPickerGroups (#6703 F1 · F4: 시스템 지원 언어 감지 묶음)", () => {
  const desktopFonts = [
    { name: "Apple SD Gothic Neo", localizedName: "Apple SD 산돌고딕 Neo", languages: ["ko"] as const },
    { name: "My Custom Korean", localizedName: "내 맞춤 한글체", languages: ["ko"] as const },
    { name: "Pretendard", languages: [] as const },
    { name: "Custom Studio JP", languages: ["ja"] as const },
    { name: "Custom Studio SC", languages: ["zh-Hans"] as const },
    { name: "Custom Studio TC", languages: ["zh-Hant"] as const },
    { name: "Helvetica", languages: [] as const },
  ];

  it("groups user-installed CJK fonts into the first language group using system-reported language tags (F1)", () => {
    const ko = buildFontPickerGroups({
      kind: "sans",
      locale: "ko-KR",
      installedFamilies: desktopFonts.map((f) => f.name),
      installedFonts: desktopFonts,
    });
    expect(ko.languageGroup).toBe("ko");
    // Recommended candidate first, then user-installed Korean-supporting font, preserving localizedName.
    expect(ko.language).toEqual([
      { name: "Apple SD Gothic Neo", localizedName: "Apple SD 산돌고딕 Neo", installed: true },
      { name: "My Custom Korean", localizedName: "내 맞춤 한글체", installed: true },
    ]);
    // Fonts whose system language tags do NOT include "ko" stay in the second group (even if named Pretendard).
    expect(ko.installed.map((f) => f.name)).toEqual([
      "Custom Studio JP",
      "Custom Studio SC",
      "Custom Studio TC",
      "Helvetica",
      "Pretendard",
    ]);

    const ja = buildFontPickerGroups({
      kind: "sans",
      locale: "ja-JP",
      installedFamilies: desktopFonts.map((f) => f.name),
      installedFonts: desktopFonts,
    });
    expect(ja.languageGroup).toBe("ja");
    expect(ja.language.map((f) => f.name)).toEqual(["Custom Studio JP"]);

    const sc = buildFontPickerGroups({
      kind: "sans",
      locale: "zh-Hans",
      installedFamilies: desktopFonts.map((f) => f.name),
      installedFonts: desktopFonts,
    });
    expect(sc.languageGroup).toBe("zh-Hans");
    expect(sc.language.map((f) => f.name)).toEqual(["Custom Studio SC"]);

    const tc = buildFontPickerGroups({
      kind: "sans",
      locale: "zh-Hant",
      installedFamilies: desktopFonts.map((f) => f.name),
      installedFonts: desktopFonts,
    });
    expect(tc.languageGroup).toBe("zh-Hant");
    expect(tc.language.map((f) => f.name)).toEqual(["Custom Studio TC"]);
  });

  it("uses a single installed group with no language group for en-US, es-419, and fr-FR even with language tags (F4)", () => {
    for (const locale of ["en-US", "es-419", "fr-FR"] as const) {
      const latin = buildFontPickerGroups({
        kind: "sans",
        locale,
        installedFamilies: desktopFonts.map((f) => f.name),
        installedFonts: desktopFonts,
      });
      expect(latin.languageGroup, locale).toBeNull();
      expect(latin.language, locale).toEqual([]);
      expect(latin.installed.map((f) => f.name), locale).toEqual([
        "Apple SD Gothic Neo",
        "Custom Studio JP",
        "Custom Studio SC",
        "Custom Studio TC",
        "Helvetica",
        "My Custom Korean",
        "Pretendard",
      ]);
    }
  });

  it("falls back to the curated static list when language metadata is absent (browser path)", () => {
    const browser = buildFontPickerGroups({
      kind: "sans",
      locale: "ko-KR",
      installedFamilies: ["Apple SD Gothic Neo", "My Custom Korean", "Pretendard", "Helvetica"],
    });
    expect(browser.language.map((f) => f.name)).toEqual(["Apple SD Gothic Neo", "Pretendard"]);
    expect(browser.installed.map((f) => f.name)).toEqual(["Helvetica", "My Custom Korean"]);
  });
});
