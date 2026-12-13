import { describe, expect, it } from "vitest";
import enCatalog from "../../i18n/catalogs/en-US/myTools.json";
import koCatalog from "../../i18n/catalogs/ko-KR/myTools.json";
import jaCatalog from "../../i18n/catalogs/ja-JP/myTools.json";
import zhHansCatalog from "../../i18n/catalogs/zh-Hans/myTools.json";
import zhHantCatalog from "../../i18n/catalogs/zh-Hant/myTools.json";
import esCatalog from "../../i18n/catalogs/es-419/myTools.json";
import frCatalog from "../../i18n/catalogs/fr-FR/myTools.json";
import { INSTALL_ONLY_TOOL_IDS, LOCAL_TOOL_NAME } from "../hostedAgents/detect";
import {
  INSTALL_ONLY_STATUS_KEYS,
  INSTALL_ONLY_TOOL_GUIDE_URL,
  INSTALL_ONLY_TOOL_SPECS,
  MY_TOOLS_UNKNOWN_STATUS_KEY,
  installOnlyToolTone,
  installOnlyToolView,
  myToolsScanStatusKey,
  toolVersionDisplay,
} from "./localTools";

const ALL_CATALOGS: Readonly<Record<string, Record<string, string>>> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

describe("내 도구 4종 순수 모델 (#6494)", () => {
  it("설치 전용 도구의 상태를 checking · installed · not-installed로 나눈다", () => {
    expect(installOnlyToolView(null, false)).toBe("checking");
    expect(installOnlyToolView({ id: "grok", installed: true, auth: "unknown" }, true)).toBe("checking");
    expect(installOnlyToolView({ id: "grok", installed: true, auth: "unknown" }, false)).toBe("installed");
    expect(installOnlyToolView({ id: "antigravity", installed: false, auth: "unknown" }, false)).toBe("not-installed");

    expect(installOnlyToolTone("checking")).toBe("run");
    expect(installOnlyToolTone("installed")).toBe("ok");
    expect(installOnlyToolTone("not-installed")).toBe("mute");
    expect(INSTALL_ONLY_STATUS_KEYS.installed).toBe("myTools.status.installed");
    expect(INSTALL_ONLY_STATUS_KEYS["not-installed"]).toBe("myTools.status.notInstalled");
    expect(MY_TOOLS_UNKNOWN_STATUS_KEY).toBe("myTools.status.needsCheck");
  });

  it("다시 찾기 상태 문구 키가 읽는 동안 · 초기 완료 · 다시 찾기 완료를 구별한다", () => {
    expect(myToolsScanStatusKey({ scanning: true, hasProbes: false, rescanned: false })).toBe(
      "myTools.rescan.statusScanning"
    );
    expect(myToolsScanStatusKey({ scanning: true, hasProbes: true, rescanned: true })).toBe(
      "myTools.rescan.statusScanning"
    );
    expect(myToolsScanStatusKey({ scanning: false, hasProbes: false, rescanned: false })).toBe(
      "myTools.rescan.statusScanning"
    );
    expect(myToolsScanStatusKey({ scanning: false, hasProbes: true, rescanned: false })).toBe(
      "myTools.rescan.statusReady"
    );
    expect(myToolsScanStatusKey({ scanning: false, hasProbes: true, rescanned: true })).toBe(
      "myTools.rescan.statusDone"
    );
    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      for (const key of ["myTools.rescan.statusScanning", "myTools.rescan.statusReady", "myTools.rescan.statusDone"]) {
        expect(catalog[key], `${locale}:${key} uses {count}`).toMatch(/\{count,\s*(number|plural)\b/);
        expect(catalog[key], `${locale}:${key} no hardcoded 4`).not.toMatch(/네 가지|\bfour\b|cuatro|quatre|4つ|四个|四個/i);
      }
    }
  });

  it("알 수 없는 버전은 빈 값이다", () => {
    expect(toolVersionDisplay(undefined)).toBe("");
    expect(toolVersionDisplay(null)).toBe("");
    expect(toolVersionDisplay("")).toBe("");
    expect(toolVersionDisplay("   ")).toBe("");
    expect(toolVersionDisplay(" 1.2.3 ")).toBe("1.2.3");
  });

  it("공식 안내 주소는 모두 안전한 https 주소이고 opener 셸 규칙을 지킨다", () => {
    for (const id of INSTALL_ONLY_TOOL_IDS) {
      const url = INSTALL_ONLY_TOOL_GUIDE_URL[id];
      expect(url.startsWith("https://")).toBe(true);
      expect(url).toBe(INSTALL_ONLY_TOOL_SPECS[id].guideUrl);
      expect(/[\s"'&|<>^]/.test(url)).toBe(false);
    }
  });

  it("넷째 줄의 안내 주소는 증보 A1의 글자 그대로이고 호스트가 정확히 antigravity.google이다", () => {
    const url = INSTALL_ONLY_TOOL_GUIDE_URL.antigravity;
    expect(url).toBe("https://antigravity.google/product/antigravity-cli");
    const parsed = new URL(url);
    expect(parsed.protocol).toBe("https:");
    expect(parsed.hostname).toBe("antigravity.google");
    expect(parsed.host).toBe("antigravity.google");
    expect(parsed.username + parsed.password + parsed.port).toBe("");
    expect(Object.keys(INSTALL_ONLY_TOOL_GUIDE_URL)).toEqual(["grok", "antigravity"]);
  });

  it("설치만 보는 두 줄의 이름은 일곱 언어 모두 이름 한 표의 글자이고 API 키 글이 없다", () => {
    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      for (const id of INSTALL_ONLY_TOOL_IDS) {
        const spec = INSTALL_ONLY_TOOL_SPECS[id];
        expect(catalog[spec.nameKey], `${locale}:${id}`).toBe(LOCAL_TOOL_NAME[id]);
      }
      const four = ["nameKey", "detailKey", "guideLabelKey"] as const;
      for (const field of four) {
        const text = catalog[INSTALL_ONLY_TOOL_SPECS.antigravity[field]] ?? "";
        expect(text, `${locale}:${field}`).not.toMatch(/Gemini|API/);
      }
    }
  });

  it("새로 추가한 myTools 사전 키가 7개 언어 장부에 모두 비어 있지 않게 들어 있다", () => {
    const en = ALL_CATALOGS["en-US"];
    const ko = ALL_CATALOGS["ko-KR"];
    const expectedKeys = Object.keys(en).sort();
    expect(expectedKeys.length).toBeGreaterThanOrEqual(15);
    expect(ko["myTools.status.needsCheck"]).toBe("확인 필요");
    // 증보 A1: 넷째 줄에서 API 키 안내가 빠지고 Grok Build 줄과 같은 뜻이 된다.
    expect(ko["myTools.installOnly.antigravityDetail"]).toBe(ko["myTools.installOnly.grokDetail"]);
    expect(ko["myTools.installOnly.antigravityGuide"]).toBe(ko["myTools.installOnly.grokGuide"]);
    expect(Object.keys(ko).filter((key) => /gemini/i.test(key))).toEqual([]);
    expect(Object.keys(ALL_CATALOGS)).toHaveLength(7);
    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      expect(Object.keys(catalog).sort()).toEqual(expectedKeys);
      for (const key of expectedKeys) {
        expect(catalog[key]?.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(catalog[key], `${locale}:${key} em-dash`).not.toMatch(/[—–]/);
        if (locale !== "ko-KR") {
          expect(catalog[key], `${locale}:${key} hangul`).not.toMatch(/[가-힣]/);
        }
      }
    }
  });
});
