import type { Page } from "playwright";

/** 앱의 스크립트보다 먼저 심는다. */
export function installSlowPage(): void;
/** 지금부터 이 페이지를 `rate` 배 늦춘다. */
export function slowDown(page: Page, rate: number): Promise<void>;
