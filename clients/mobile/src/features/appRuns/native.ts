import type {AppRunBatch, AppRunLine} from '@momo/core/features/appRuns/model';
import {requireOptionalNativeModule} from 'expo-modules-core';

// =============================================================================
// 네이티브 장부(`modules/momo-app-runs-native`)와 만나는 자리 (#8174, ADR-0238 D2).
//
// 세는 일은 네이티브가 한다: 화면 코드가 뜨기 전에 꺼진 것도 세야 해서다. 여기서는 서버를 짧은 열쇠로만 부르고 주소를 넘기지 않는다.
// 부품이 없는 판과 개발용 빌드에서는 null 이다 — 세지 않으니 알릴 것도, 끌 것도 없다.
// =============================================================================

/** 장부의 한 줄. 폰이 아는 것은 쓴 횟수와 알리지 않고 끝난 수 둘이다(D2 — 첫 판에는 「스스로 꺼짐」이 없다). */
type Line = Pick<AppRunLine, 'day' | 'appVersion' | 'build' | 'sessions' | 'endedUnknown'>;

export interface MomoAppRunsNative {
  counts: boolean;
  isOn(): boolean;
  setOn(on: boolean): void;
  openServer(slot: string): void;
  closeServer(): void;
  /** 거짓이면 적지 못했고, 그 서버의 몫이 파일에 그대로 있다. */
  forgetServer(slot: string): boolean;
  dropUnsent(slot: string): void;
  unsent(slot: string): string | null;
  seal(slot: string, batch: string, lines: string): boolean;
  keepPending(batch: string, lines: string, notBefore: number | null): void;
}

const found = requireOptionalNativeModule<MomoAppRunsNative>('MomoAppRuns');

export const appRunsNative: MomoAppRunsNative | null = found?.counts === true ? found : null;

export interface Unsent {
  /** 끝났고 아직 묶지 않은 몫. */
  lines: AppRunLine[];
  /** 보냈거나 보내던 묶음. 답을 받기 전에는 다음 묶음을 만들지 않는다. */
  pending: (AppRunBatch & {notBefore: number | null}) | null;
}

const wide = ({day, appVersion, build, sessions, endedUnknown}: Line): AppRunLine => ({
  day, surface: 'ios', appVersion, build, sessions, crashed: 0, endedUnknown, screenLost: 0,
});
const narrow = (lines: readonly AppRunLine[]): string =>
  JSON.stringify(lines.map(({day, appVersion, build, sessions, endedUnknown}): Line => ({day, appVersion, build, sessions, endedUnknown})));

/** 이 서버에 아직 보내지 않은 몫. 지금 읽을 수 없으면 null(없는 것과 다르다). */
export function readUnsent(native: MomoAppRunsNative, slot: string): Unsent | null {
  const raw = native.unsent(slot);
  if (raw === null) return null;
  const {lines, pending} = JSON.parse(raw) as {
    lines: Line[];
    pending?: {batch: string; lines: Line[]; notBefore?: number} | null;
  };
  return {
    lines: lines.map(wide),
    pending: pending ? {batch: pending.batch, lines: pending.lines.map(wide), notBefore: pending.notBefore ?? null} : null,
  };
}

/** 하루 줄에서 덜어 내 묶음으로 적는다. 거짓이면 적지 못한 것이고, 적지 못한 묶음은 보내지 않는다. */
export function seal(native: MomoAppRunsNative, slot: string, {batch, lines}: AppRunBatch): boolean {
  return native.seal(slot, batch, narrow(lines));
}

/** 묶음에 남길 줄과 다시 보낼 때. 줄이 없으면 묶음이 지워진다. */
export function keepPending(native: MomoAppRunsNative, batch: string, lines: readonly AppRunLine[], notBefore: number | null): void {
  native.keepPending(batch, narrow(lines), notBefore);
}
