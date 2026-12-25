import {DM_LEAVE_KEYS} from '@momo/core/features/channels/dmLeave';
import {catalog as enCatalog} from '@momo/core/i18n/generated/en-US';
import {catalog as esCatalog} from '@momo/core/i18n/generated/es-419';
import {catalog as frCatalog} from '@momo/core/i18n/generated/fr-FR';
import {catalog as jaCatalog} from '@momo/core/i18n/generated/ja-JP';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {catalog as zhHansCatalog} from '@momo/core/i18n/generated/zh-Hans';
import {catalog as zhHantCatalog} from '@momo/core/i18n/generated/zh-Hant';
import {createMessageService} from '@momo/core/i18n/service';
import {render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import {MENU_PANEL_WIDTH, menuPairLayout, type MenuPairLayout} from '../src/design/sheetModel';
import {ConfirmStep} from '../src/design/sheetParts';
import {estimateTextWidth} from '../src/design/textEstimate';
import {PRESS_MENU} from '../src/features/conversation/pressMenuLayout';

// =============================================================================
// 메뉴 안 확인의 두 단추 (#8126, 화면 검수 v0.1.51 Low 9). 영어 「Leave channel」 · 「Cancel request」가 반쪽 칸에서 두 줄로 접혔다.
// 판의 폭은 그대로 두고 단추가 서는 꼴만 고른다: 반씩 → 제 폭대로 → 위아래. 낱말은 진짜 사전에서 읽는다.
// =============================================================================

const CATALOGS = {
  'ko-KR': koCatalog,
  'en-US': enCatalog,
  'es-419': esCatalog,
  'fr-FR': frCatalog,
  'ja-JP': jaCatalog,
  'zh-Hans': zhHansCatalog,
  'zh-Hant': zhHantCatalog,
} as const;
type LocaleId = keyof typeof CATALOGS;
const LOCALES = Object.keys(CATALOGS) as LocaleId[];

/** 메뉴 안 확인 넷이 쓰는 낱말: [그만두기, 하기, 하는 중]. */
const CONFIRMS = [
  ['mobile.home.cancelKeep', 'mobile.home.cancelRequest', 'mobile.home.cancelBusy'],
  ['timeline.channelLeave.cancel', 'timeline.channelLeave.confirm', 'timeline.channelLeave.busy'],
  ['chat.actionSheet.deleteCancel', 'chat.actionSheet.delete', 'chat.actionSheet.deleting'],
  [DM_LEAVE_KEYS.cancel, DM_LEAVE_KEYS.confirm, DM_LEAVE_KEYS.busy],
] as const;

function words(locale: LocaleId, keys: (typeof CONFIRMS)[number]) {
  const {formatMessage} = createMessageService({messageLocale: locale, catalog: CATALOGS[locale]});
  const [cancel, confirm, busy] = keys.map(key => formatMessage(key as 'mobile.home.cancelKeep'));
  return {cancel: cancel!, confirm: confirm!, busy: busy!};
}

const layouts = (locale: LocaleId): MenuPairLayout[] =>
  CONFIRMS.map(keys => {
    const {cancel, confirm, busy} = words(locale, keys);
    return menuPairLayout(cancel, [confirm, busy]);
  });

describe('메뉴 안 확인의 두 단추', () => {
  it('한국어는 넷 모두 확정 시안대로 반씩 나눈다', () => {
    expect(layouts('ko-KR')).toEqual(['halves', 'halves', 'halves', 'halves']);
  });

  it('영어의 긴 말은 두 줄로 접히는 대신 제 폭대로 서고, 그래도 모자라면 위아래로 선다', () => {
    expect(layouts('en-US').slice(0, 3)).toEqual(['natural', 'natural', 'halves']);
    expect(menuPairLayout('La garder', ['Annuler la demande', 'Annulation…'])).toBe('stacked');
    // 가나와 한자도 한 글자가 한 칸이다 — 영문처럼 어리면 들어간다고 잘못 셈한다.
    expect(menuPairLayout('そのままにする', ['依頼を取り消す', '取り消し中…'])).toBe('stacked');
  });

  it('어느 언어에서도 고른 꼴이 판의 폭을 넘지 않는다', () => {
    const inner = MENU_PANEL_WIDTH - 2 * 12;
    for (const locale of LOCALES) {
      CONFIRMS.forEach((keys, index) => {
        const {cancel, confirm, busy} = words(locale, keys);
        const pad = 2 * (8 + 1);
        const [a, b] = [cancel, [confirm, busy].sort((x, y) => estimateTextWidth(y, 13, 1) - estimateTextWidth(x, 13, 1))[0]!].map(
          text => estimateTextWidth(text, 13, 1) + pad,
        ) as [number, number];
        const layout = layouts(locale)[index]!;
        const need = layout === 'halves' ? 2 * Math.max(a, b) + 8 : layout === 'natural' ? a + b + 8 : Math.max(a, b);
        expect({locale, confirm, layout, fits: need <= inner}).toEqual({locale, confirm, layout, fits: true});
      });
    }
  });

  it('메뉴와 그 안의 확인이 같은 폭을 읽는다', () => {
    expect(PRESS_MENU.width).toBe(MENU_PANEL_WIDTH);
  });
});

describe('그려진 확인', () => {
  const WINDOW = {width: 390, height: 844, scale: 3};
  const at = (fontScale: number) => jest.spyOn(Dimensions, 'get').mockReturnValue({...WINDOW, fontScale});
  beforeEach(() => at(1));
  afterEach(() => jest.restoreAllMocks());

  const draw = (cancelLabel: string, confirmLabel: string, pendingLabel: string, inMenu = true) =>
    render(
      <ConfirmStep
        inMenu={inMenu}
        testID="ask"
        headline="Leave this channel?"
        detail="An admin has to add you back."
        cancelLabel={cancelLabel}
        confirmLabel={confirmLabel}
        pendingLabel={pendingLabel}
        onCancel={() => undefined}
        onConfirm={() => undefined}
        cancelTestID="cancel"
        confirmTestID="confirm"
      />,
    );
  const box = (testID: string) => {
    const style = screen.getByTestId(testID).props.style as unknown;
    return StyleSheet.flatten((typeof style === 'function' ? style({pressed: false}) : style) as object) as Record<string, unknown>;
  };
  const order = () =>
    within(screen.getByTestId('ask-actions'))
      .getAllByRole('button')
      .map(node => node.props.testID as string);

  it('제 폭대로 서는 줄은 글자 폭에서 시작해 남는 자리만 나눈다', () => {
    draw('Cancel', 'Leave channel', 'Leaving…');
    expect(box('confirm')).toMatchObject({flex: 0, flexGrow: 1, flexShrink: 1});
    expect(box('ask-actions').flexDirection).toBe('row');
    expect(order()).toEqual(['cancel', 'confirm']);
  });

  it('큰 글자에서는 짧은 말도 위아래로 선다', () => {
    at(1.4);
    draw('취소', '채널 나가기', '나가는 중…');
    expect(box('ask-actions').flexDirection).toBe('column');
  });

  it('위아래로 서면 위험 단추가 맨 위다', () => {
    draw('La garder', 'Annuler la demande', 'Annulation…');
    expect(box('ask-actions').flexDirection).toBe('column');
    expect(order()).toEqual(['confirm', 'cancel']);
  });

  it('시트의 확인은 자리가 넓어 말이 길어도 반씩 나눈다', () => {
    draw('La garder', 'Annuler la demande', 'Annulation…', false);
    expect(box('confirm').flex).toBe(1);
    expect(box('ask-actions').flexDirection).toBe('row');
  });
});
