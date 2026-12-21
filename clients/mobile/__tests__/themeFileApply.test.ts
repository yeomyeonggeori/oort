import {exportWebThemeFile, readThemeFile, type ThemeFileLook} from '@momo/core/design/themeFile';
import refusedThemeFileColors from '@momo/core/design/__fixtures__/themeFileColors.json';
import {DEFAULT_APPEARANCE} from '@momo/core/design/appearance';
import {applyPhoneThemeFile, capturePhoneThemeSnapshot, restorePhoneThemeSnapshot, type PhoneThemePorts} from '../src/design/themeFileApply';

// 폰이 세팅 파일을 입는 길(#6243, C10-26 폰 칸): 고친 색이 든 파일은 조작 0개, 없으면 아는 칸만 바뀌고 건너뛴 칸 이름이 남는다.

function ports(over: Partial<PhoneThemePorts> = {}) {
  const calls: string[] = [];
  const value: PhoneThemePorts = {
    choice: 'light',
    signal: null,
    background: {kind: 'none'},
    restoreTheme: (theme, scheme) => calls.push(`theme:${theme}:${scheme}`),
    setSignal: signal => calls.push(`signal:${JSON.stringify(signal)}`),
    setBackground: choice => calls.push(`background:${JSON.stringify(choice)}`),
    ...over,
  };
  return {value, calls};
}

function lookOf(appearance: Partial<typeof DEFAULT_APPEARANCE> & Record<string, unknown>): ThemeFileLook {
  const out = exportWebThemeFile({...DEFAULT_APPEARANCE, marks: {}, ...appearance} as never, null, '노을 산책');
  if (!out.ok) throw new Error(out.reason);
  const read = readThemeFile(out.text);
  if (!read.ok) throw new Error(read.step);
  return read.look;
}

describe('폰이 세팅 파일을 입는 길', () => {
  it.each(refusedThemeFileColors)('색 판정이 거절한 파일은 세터를 하나도 부르지 않는다', fields => {
    const {value, calls} = ports();
    const read = readThemeFile(JSON.stringify({format: 'oort-theme', version: 1, id: 'look', name: '밤', extends: 'oort:dawnsky', ...fields}));
    if (!read.ok) throw new Error(read.step);
    const result = applyPhoneThemeFile(read.look, value);
    expect(calls).toEqual([]);
    expect(result.kind).toBe('rejected');
  });

  it('고친 색(사이드바 포함)이 한 칸이라도 있으면 보기만이고 세터를 하나도 부르지 않는다', () => {
    const {value, calls} = ports();
    const look = lookOf({overrides: {dark: {band: '#141B2B'}}});
    expect(applyPhoneThemeFile(look, value)).toEqual({kind: 'view-only'});
    expect(calls).toEqual([]);
  });

  it('고친 색이 없으면 아는 넷만 입고, 폰에 없는 칸 이름을 돌려준다', () => {
    const {value, calls} = ports();
    const look = lookOf({theme: 'noeul', scheme: 'dark', signal: {preset: 'hongyeom'}, wallpaper: {kind: 'preset', id: 'noeul'}, density: 'spacious'});
    expect(applyPhoneThemeFile(look, value)).toEqual({
      kind: 'applied',
      keptPhoto: false,
      skipped: ['fontSize', 'density', 'fontSans', 'fontMono'],
    });
    expect(calls).toEqual(['theme:noeul:dark', 'signal:{"preset":"hongyeom"}', 'background:{"kind":"preset","id":"noeul"}']);
  });

  it('이 폰의 사진 배경은 파일의 배경 값으로 바뀌지 않는다', () => {
    const {value, calls} = ports({background: {kind: 'photo', file: 'bg-1.jpg', width: 1200, height: 1600}});
    const result = applyPhoneThemeFile(lookOf({wallpaper: {kind: 'solid', id: 'sage'}}), value);
    expect(result).toMatchObject({kind: 'applied', keptPhoto: true});
    expect(calls.some(call => call.startsWith('background:'))).toBe(false);
  });

  it('스냅샷을 뜬 뒤 되돌리면 적용 전 폰 모양(테마 · 색 모드 · 강조색 · 배경)으로 한 번에 돌아온다', () => {
    const {value, calls} = ports({choice: 'dark', signal: {preset: 'seongun'}, background: {kind: 'solid', id: 'sage'}});
    const before = capturePhoneThemeSnapshot('graphite', value);
    applyPhoneThemeFile(lookOf({theme: 'noeul', scheme: 'light', signal: {preset: 'hongyeom'}, wallpaper: undefined}), value);
    expect(calls).toEqual([
      'theme:noeul:light',
      'signal:{"preset":"hongyeom"}',
      'background:{"kind":"none"}',
    ]);
    calls.length = 0;
    restorePhoneThemeSnapshot(before, value);
    expect(calls).toEqual([
      'theme:graphite:dark',
      'signal:{"preset":"seongun"}',
      'background:{"kind":"solid","id":"sage"}',
    ]);
  });
});
