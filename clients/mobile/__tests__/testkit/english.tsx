import {screen} from '@testing-library/react-native';
import React from 'react';

import {createMobileLocaleController} from '../../src/i18n/controller';
import {MobileLocaleProvider} from '../../src/i18n/LocaleProvider';

const controller = () =>
  createMobileLocaleController({
    port: {
      readPreference: () => 'en-US',
      writePreference: () => {},
      readDevice: () => ({languages: ['en-US'], timeZone: 'Asia/Seoul'}),
    },
  });

/** 화면을 영어로 세운다. 사전을 읽은 뒤에 그려지므로 첫 단정은 `findBy…` 로 기다린다. */
export function English({children}: {children: React.ReactNode}): React.JSX.Element {
  return <MobileLocaleProvider createController={controller}>{children}</MobileLocaleProvider>;
}

type Node = string | {props: Record<string, unknown>; children: Node[] | null};
const SPOKEN = ['accessibilityLabel', 'accessibilityHint', 'placeholder'] as const;

/**
 * 지금 화면에서 보이거나 읽히는 말 가운데 한글이 든 것. 이름 · 채널 이름처럼 사람이 쓴 글은 `names` 로 빼고 센다. 문장마다 시험을 하나씩 적으면
 * 빠뜨린 문장을 놓친다 — 화면 전체에서 남은 것을 찾는다.
 */
export function koreanLeft(names: readonly string[] = []): string[] {
  const found: string[] = [];
  const see = (value: unknown) => {
    if (typeof value !== 'string') return;
    const rest = names.reduce((text, name) => text.split(name).join(''), value);
    if (/[가-힣]/.test(rest)) found.push(value);
  };
  const walk = (node: Node | Node[] | null) => {
    if (node === null) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'string') return see(node);
    SPOKEN.forEach(prop => see(node.props[prop]));
    walk(node.children);
  };
  walk(screen.toJSON() as Node | Node[] | null);
  return found;
}
