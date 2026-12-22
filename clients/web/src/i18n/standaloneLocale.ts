import { createDeferredLocaleService } from "@momo/core/i18n/deferred";
import { catalog as english } from "@momo/core/i18n/generated/en-US";
import { resolveLocaleContext, type LocaleService } from "@momo/core/i18n";

/**
 * 공급자 밖에서 문구를 읽는 자리(훅의 대체 · React 밖의 모듈)가 쓰는 언어 서비스 한 벌 (#8029).
 *
 * 제품 앱에서는 `boot.ts`가 설치한 앱의 언어 서비스 그대로다. 설치 전에 읽는 것은 공급자 없이 화면을 세우는 시험 ·
 * 하네스뿐이고, 그때만 영어 사전으로 답한다. 출시 빌드(`MODE === "production"`)에서는 이 값이 상수 `undefined`가 되어
 * 영어 사전이 첫 묶음에서 빠진다. `gates/gate-boot-bundle.mjs`가 배포되는 산출물에서 그 사실을 잰다.
 */
const FIXTURE_ENGLISH = import.meta.env.MODE === "production" ? undefined : english;

let installed: LocaleService | undefined;
let fixture: LocaleService | undefined;

export function installLocaleService(service: LocaleService): void {
  installed = service;
}

export function standaloneLocale(): LocaleService {
  return installed ?? (fixture ??= createDeferredLocaleService({
    ...resolveLocaleContext("en-US", { languages: [] }),
    catalog: FIXTURE_ENGLISH,
    fallbackCatalog: FIXTURE_ENGLISH,
  }));
}
