import {ProjectNews} from '@momo/core/features/projects/news';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';

import {FixedScheme} from '../src/design/theme';
import {ProjectNewsCard} from '../src/features/conversation/ProjectNewsCard';

const id = '0190aaaa-0000-7000-8000-000000000001';
const row = {messageId: id, done: true, title: '<b>@봄</b>', result: 'https://example.test/봄'};
const member = {projectId: '0190aaaa-0000-7000-8000-000000000002', number: 17};
afterEach(cleanup);

function open(cards: unknown[]) {
  const news = new ProjectNews(async () => ({cards}));
  const onOpen = jest.fn();
  news.connect();
  render(<FixedScheme scheme="light"><ProjectNewsCard news={news} messageId={id} onOpen={onOpen} /></FixedScheme>);
  return {news, onOpen};
}

it('멤버에게는 완료 표시, 제목과 결과 한 줄, 누르면 업무가 열린다', async () => {
  const {news, onOpen} = open([{...row, ...member}]);
  const button = await screen.findByRole('button', {name: /완료/});
  expect(screen.getByText(row.title)).toHaveProp('numberOfLines', 1);
  expect(screen.getByText(row.result)).toHaveProp('numberOfLines', 1);
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.press(button);
  expect(onOpen).toHaveBeenCalledWith(17);
  act(() => news.disconnect());
  expect(screen.getByText('업무 소식이 있어요')).toBeTruthy();
  expect(screen.queryByText(row.title)).toBeNull();
});

it('멤버가 아니면 다음 단계만 읽고 열지 못한다', async () => {
  open([{...row, done: false, stageName: '시안 검토', result: undefined}]);
  expect(await screen.findByText('시안 검토')).toBeTruthy();
  expect(screen.queryByText(row.result)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('답에 없는 글은 고정 문장만 보인다', async () => {
  open([]);
  await act(async () => {await Promise.resolve();});
  expect(screen.getByText('업무 소식이 있어요')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
