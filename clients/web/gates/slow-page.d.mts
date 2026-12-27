import type { Page } from "playwright";

/** 앱의 스크립트보다 먼저 심는다. */
export function installSlowPage(): void;
/** 개발 맥을 `times` 배 늦춘 것과 비슷해지는 배수(1 이상 `times` 이하). */
export function slowRate(times: number): number;
/** 지금부터 이 페이지를 `rate` 배 늦춘다. */
export function slowDown(page: Page, rate: number): Promise<void>;
