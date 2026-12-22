import type {SignalChoice} from '@momo/core/design/appearance';
import type {CustomizeItemId} from '@momo/core/design/customizeMap';
import type {ThemeRef} from '@momo/core/design/themeResolve';
import {planPhoneThemeFile, type ThemeFileLook} from '@momo/core/design/themeFile';
import {judgeThemeFileColors} from '@momo/core/design/themeFileColors';
import {isPresetId, isSolidId, type BackgroundChoice} from '@momo/core/design/mobileBackground';
import type {ThemeChoice} from './theme';

// =============================================================================
// 폰이 세팅 파일을 입는 길 (#6243, ADR-0186 증보 2026-12-03 A C10-21 셋째 줄 · C10-26).
//
// 판정은 코어 `planPhoneThemeFile`이다: 모드별 고친 색(사이드바 포함)이 한 칸이라도 있으면 **보기만**(조작 0개, 반쪽만 입히지
// 않는다), 없으면 폰이 아는 넷(색 모드 · 테마 · 강조색 · 배경) 가운데 파일에 든 칸만 입고 나머지 칸 이름을 돌려준다. 이 파일은 그
// 계획을 프로바이더의 세터에 잇기만 한다. 이 기기의 사진 배경은 파일 값으로 바뀌지 않는다(C10-24 3).
//
// 화면(설정 › 보기 › 테마의 「이 세팅」 묶음, 문서 고르기)은 후속 칸이다. 그때 화면은 이 함수 하나만 부른다.
// =============================================================================

/** 프로바이더(`useTheme()`)에서 이 길이 쓰는 것만. */
export interface PhoneThemePorts {
  choice: ThemeChoice;
  signal: SignalChoice;
  background: BackgroundChoice;
  restoreTheme: (theme: ThemeRef, scheme: ThemeChoice) => void;
  setSignal: (signal: SignalChoice) => void;
  setBackground: (choice: BackgroundChoice) => void;
}

type PhoneThemeFileResult =
  | {kind: 'rejected'; reason: 'signal' | 'color'}
  | {kind: 'view-only'}
  | {kind: 'applied'; skipped: CustomizeItemId[]; keptPhoto: boolean};

function backgroundOf(next: {kind: 'none'} | {kind: 'solid' | 'preset'; id: string}): BackgroundChoice | null {
  if (next.kind === 'none') return {kind: 'none'};
  if (next.kind === 'solid') return isSolidId(next.id) ? {kind: 'solid', id: next.id} : null;
  return isPresetId(next.id) ? {kind: 'preset', id: next.id} : null;
}

/** 적용 · 입어 보기 전 폰의 원래 모양 스냅샷(#6245). 한 번의 되돌리기로 복원한다. */
export interface PhoneThemeSnapshot {
  readonly theme: ThemeRef;
  readonly choice: ThemeChoice;
  readonly signal: SignalChoice;
  readonly background: BackgroundChoice;
}

/** 지금 폰 모양의 스냅샷을 뜬다. 입어 보기 종료 · 적용 뒤 되돌리기의 기준이다. */
export function capturePhoneThemeSnapshot(
  theme: ThemeRef,
  ports: Pick<PhoneThemePorts, 'choice' | 'signal' | 'background'>,
): PhoneThemeSnapshot {
  return {
    theme,
    choice: ports.choice,
    signal: ports.signal,
    background: ports.background,
  };
}

/** 스냅샷으로 폰 모양을 한 번에 되돌린다. */
export function restorePhoneThemeSnapshot(
  snapshot: PhoneThemeSnapshot,
  ports: Pick<PhoneThemePorts, 'restoreTheme' | 'setSignal' | 'setBackground'>,
): void {
  ports.restoreTheme(snapshot.theme, snapshot.choice);
  ports.setSignal(snapshot.signal);
  ports.setBackground(snapshot.background);
}

/** 읽은 파일(`readThemeFile`이 통과시킨 값)을 폰에 입힌다. 보기만인 파일에는 세터를 하나도 부르지 않는다. */
export function applyPhoneThemeFile(look: ThemeFileLook, ports: PhoneThemePorts): PhoneThemeFileResult {
  const colors = judgeThemeFileColors(look, ports.signal);
  if (!colors.ok) return {kind: 'rejected', reason: colors.reason};
  const plan = planPhoneThemeFile(look);
  if (plan.kind === 'view-only') return plan;
  const {patch} = plan;
  ports.restoreTheme(patch.theme, patch.scheme ?? ports.choice);
  if (patch.signal !== undefined) ports.setSignal(patch.signal);
  let keptPhoto = false;
  if (patch.background !== undefined) {
    const next = backgroundOf(patch.background);
    if (ports.background.kind === 'photo') keptPhoto = true;
    else if (next) ports.setBackground(next);
  }
  return {kind: 'applied', skipped: plan.skipped, keptPhoto};
}
