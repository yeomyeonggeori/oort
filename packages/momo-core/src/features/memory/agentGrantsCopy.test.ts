import { describe, expect, it } from "vitest";
import enCatalog from "../../i18n/catalogs/en-US/memoryGrants.json";
import esCatalog from "../../i18n/catalogs/es-419/memoryGrants.json";
import frCatalog from "../../i18n/catalogs/fr-FR/memoryGrants.json";
import jaCatalog from "../../i18n/catalogs/ja-JP/memoryGrants.json";
import koCatalog from "../../i18n/catalogs/ko-KR/memoryGrants.json";
import zhHansCatalog from "../../i18n/catalogs/zh-Hans/memoryGrants.json";
import zhHantCatalog from "../../i18n/catalogs/zh-Hant/memoryGrants.json";
import { loadMessageCatalog } from "../../i18n/catalogs";
import { supportedLocales } from "../../i18n/locale";
import { createMessageService } from "../../i18n/service";
import type { MessageDiagnostic } from "../../i18n/types";
import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError } from "../../lib/api";
import { findLegacyTerms } from "../ai/aiHubModel";
import {
  AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS,
  AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS,
  AGENT_TEAM_MEMORY_CLASSIFICATION_KEYS,
  AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS,
  AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS,
  AGENT_TEAM_MEMORY_GRANT_ACTION_KEYS,
  AGENT_TEAM_MEMORY_GRANT_FAILURE_KEYS,
  AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS,
  AGENT_TEAM_MEMORY_GRANT_CONFIRM_LOCAL_MACHINE_LEAD_KEY,
  AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS,
  AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS,
  AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
  AGENT_TEAM_MEMORY_GRANT_STATE_KEYS,
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS,
  agentTeamMemoryCallableByKey,
  agentTeamMemoryClassificationKey,
  agentTeamMemoryExecutionPlaceKey,
  agentTeamMemoryExecutionPlaceSummaryKey,
  agentTeamMemoryExecutionSideKey,
  agentTeamMemoryGrantErrorKey,
  agentTeamMemoryGrantStateKey,
  agentTeamMemoryModelLicenseOwnerKey,
} from "./agentGrantsCopyKeys";
import {
  AGENT_TEAM_MEMORY_CALLABLE_BY,
  AGENT_TEAM_MEMORY_EXECUTION_PLACES,
  AGENT_TEAM_MEMORY_EXECUTION_SIDES,
  AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS,
  AGENT_TEAM_MEMORY_GRANT_STATES,
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS,
} from "./agentGrantsModel";

const ALL_CATALOGS: Readonly<Record<string, Record<string, string>>> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

describe("team-memory grants 7-language dictionary parity (#7390)", () => {
  it("ships the exact same non-empty key set across all seven locales", () => {
    expect(Object.keys(ALL_CATALOGS).sort()).toEqual([...supportedLocales].sort());
    const expectedKeys = Object.keys(enCatalog).sort();
    expect(expectedKeys.length).toBeGreaterThanOrEqual(30);

    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      const keys = Object.keys(catalog).sort();
      expect(keys, `${locale} key set`).toEqual(expectedKeys);
      expect(keys.length, `${locale} key count`).toBe(expectedKeys.length);
      for (const key of expectedKeys) {
        const value = catalog[key];
        expect(value?.trim().length, `${locale}:${key} non-empty`).toBeGreaterThan(0);
        expect(value, `${locale}:${key} no em-dash`).not.toMatch(/[—–]/);
      }
    }
  });

  it("keeps Korean free of English letters and legacy terms, and English (and other non-Korean locales) free of Hangul", () => {
    for (const [key, value] of Object.entries(koCatalog)) {
      // ICU placeholders (`{name}`) are code, not copy.
      expect(value.replace(/\{[^}]*\}/g, ""), `ko-KR:${key} must contain zero English letters`).not.toMatch(/[A-Za-z]/);
      expect(findLegacyTerms(value), `ko-KR:${key} legacy terms`).toEqual([]);
      expect(value, `ko-KR:${key} progress word`).not.toMatch(/[가-힣]하는 중…?$/);
    }

    for (const [locale, catalog] of Object.entries(ALL_CATALOGS)) {
      if (locale === "ko-KR") continue;
      for (const [key, value] of Object.entries(catalog)) {
        expect(value, `${locale}:${key} must contain zero Hangul`).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
      }
    }
  });

  it("formats every memoryGrants key across all seven compiled catalogs without missing-message diagnostics", async () => {
    const keys = Object.keys(enCatalog) as PlainMessageKey[];
    for (const locale of supportedLocales) {
      const catalog = await loadMessageCatalog(locale);
      const diagnostics: MessageDiagnostic[] = [];
      const service = createMessageService({
        messageLocale: locale,
        catalog,
        onDiagnostic: (entry) => diagnostics.push(entry),
      });
      for (const key of keys) {
        const formatted = (key as string) === AGENT_TEAM_MEMORY_GRANT_CONFIRM_LOCAL_MACHINE_LEAD_KEY
          ? service.formatMessage(key, { name: locale === "ko-KR" ? "구성원" : "Bo" } as never)
          : service.formatMessage(key);
        expect(formatted.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        if (locale === "ko-KR") {
          expect(formatted, `ko-KR formatted ${key}`).not.toMatch(/[A-Za-z]/);
        }
        if (locale === "en-US") {
          expect(formatted, `en-US formatted ${key}`).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
        }
      }
      expect(diagnostics, `${locale} diagnostics`).toEqual([]);
    }
  });

  it("wires every closed model enum, error kind, action, and screen slot to a dictionary key", () => {
    const allCatalogKeys = new Set(Object.keys(enCatalog));
    const referenced = new Set<string>([
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_STATE_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_CLASSIFICATION_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_ACTION_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_FAILURE_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS),
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS),
      AGENT_TEAM_MEMORY_GRANT_CONFIRM_LOCAL_MACHINE_LEAD_KEY,
      ...Object.values(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS),
    ]);

    for (const key of referenced) {
      expect(allCatalogKeys.has(key), `referenced key ${key}`).toBe(true);
    }
    expect(referenced.size).toBe(allCatalogKeys.size);

    for (const s of AGENT_TEAM_MEMORY_GRANT_STATES) {
      expect(agentTeamMemoryGrantStateKey(s)).toBe(AGENT_TEAM_MEMORY_GRANT_STATE_KEYS[s]);
    }
    for (const p of AGENT_TEAM_MEMORY_EXECUTION_PLACES) {
      expect(agentTeamMemoryExecutionPlaceKey(p)).toBe(AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS[p]);
      expect(Object.values(AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS)).toContain(
        agentTeamMemoryExecutionSideKey(p)
      );
    }
    expect(agentTeamMemoryExecutionPlaceSummaryKey("same_server")).toBe(
      "memoryGrants.place.insideServer"
    );
    expect(agentTeamMemoryExecutionPlaceSummaryKey("shared_runner")).toBe(
      "memoryGrants.place.insideServer"
    );
    expect(agentTeamMemoryExecutionPlaceSummaryKey("dedicated_runner")).toBe(
      "memoryGrants.place.insideServer"
    );
    expect(agentTeamMemoryExecutionPlaceSummaryKey("local_machine")).toBe(
      "memoryGrants.place.localMachine"
    );
    expect(agentTeamMemoryExecutionPlaceSummaryKey("external_connection")).toBe(
      "memoryGrants.place.externalConnection"
    );
    for (const owner of AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS) {
      expect(agentTeamMemoryModelLicenseOwnerKey(owner)).toBe(
        AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS[owner]
      );
    }
    expect(Object.keys(AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS).sort()).toEqual(
      [...AGENT_TEAM_MEMORY_EXECUTION_SIDES].sort()
    );
    for (const c of AGENT_TEAM_MEMORY_CALLABLE_BY) {
      expect(agentTeamMemoryCallableByKey(c)).toBe(AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS[c]);
    }
    expect(Object.keys(AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS).sort()).toEqual(
      [...AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS].sort()
    );
    expect(Object.keys(AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS).sort()).toEqual(
      [...AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS].sort()
    );

    expect(
      agentTeamMemoryClassificationKey({ classification: undefined, classificationStatus: "pending" })
    ).toBe("memoryGrants.kind.pending");
    expect(
      agentTeamMemoryClassificationKey({ classification: "personal", classificationStatus: "classified" })
    ).toBe("memoryGrants.kind.personal");

    // 403 and 404 share one error key.
    expect(agentTeamMemoryGrantErrorKey(new ApiError(403, "forbidden"))).toBe(
      agentTeamMemoryGrantErrorKey(new ApiError(404, "not found"))
    );
    expect(agentTeamMemoryGrantErrorKey(new ApiError(403, "forbidden"))).toBe(
      "memoryGrants.error.unavailableOrForbidden"
    );
  });
});
